(function (root) {
    'use strict';
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    function keyOf(session) {
        try {
            const part = session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            const claims = JSON.parse(root.atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
            const uid = session.user.id;
            return UUID.test(uid) && claims.sub === uid && UUID.test(claims.session_id)
                ? uid + ':' + claims.session_id : null;
        } catch { return null; }
    }
    function failure(code) { const e = new Error(code); e.code = code; return e; }
    function create(client, options = {}) {
        let observedKey = null, confirmedKey = null, epoch = 0, timer = null, channel = null;
        let flight = null, replacing = null;
        function stopWatch() {
            if (timer !== null) root.clearInterval(timer);
            timer = null;
            const previous = channel; channel = null;
            if (previous) Promise.resolve(client.removeChannel(previous)).catch(() => {});
        }
        function observe(session) {
            const next = keyOf(session);
            if (next === observedKey) return;
            epoch++; observedKey = next; confirmedKey = null; flight = null;
            stopWatch(); options.onIdentityChange?.(session);
        }
        async function stillCurrent(key, version) {
            const { data, error } = await client.auth.getSession();
            return !error && version === epoch && observedKey === key && keyOf(data?.session) === key;
        }
        async function replaceLocal(key, version) {
            if (replacing?.key === key) return replacing.promise;
            const promise = (async () => {
                if (!(await stillCurrent(key, version)) || version !== epoch || observedKey !== key) return;
                stopWatch(); confirmedKey = null;
                options.onReplaced?.();
                // A displaced browser must never revoke the newer device globally.
                await client.auth.signOut({ scope: 'local' });
            })();
            replacing = { key, promise };
            try { await promise; } finally { if (replacing?.promise === promise) replacing = null; }
        }
        function watch(session, key) {
            if (timer !== null) return;
            timer = root.setInterval(() => { checkNow().catch(() => {}); }, options.intervalMs || 15000);
            if (typeof client.channel !== 'function') return;
            channel = client.channel('account-session:' + session.user.id)
                .on('postgres_changes', { event: '*', schema: 'public', table: 'account_active_sessions',
                    filter: 'user_id=eq.' + session.user.id }, () => {
                    if (observedKey === key) checkNow().catch(() => {});
                }).subscribe();
        }
        async function ensure(session) {
            const key = keyOf(session);
            if (!key) { options.onUnverified?.(); throw failure('session_invalid'); }
            const local = await client.auth.getSession();
            if (local.error) { options.onUnverified?.(); throw failure('session_check_unavailable'); }
            if (keyOf(local.data?.session) !== key) throw failure('session_changed');
            observe(session);
            if (flight?.key === key) return flight.promise;
            const version = epoch;
            const rpc = confirmedKey === key ? 'is_current_web_session' : 'claim_current_web_session';
            const promise = (async () => {
                const { data, error } = await client.rpc(rpc);
                if (!(await stillCurrent(key, version)) || version !== epoch || observedKey !== key) throw failure('session_changed');
                if (error) { options.onUnverified?.(); throw failure('session_check_unavailable'); }
                if (data === false) {
                    await replaceLocal(key, version);
                    throw failure('session_replaced');
                }
                if (data !== true) { options.onUnverified?.(); throw failure('session_check_unavailable'); }
                confirmedKey = key;
                watch(session, key);
                return session;
            })();
            flight = { key, promise };
            try { return await promise; }
            catch (error) {
                if (error.code !== 'session_changed' && error.code !== 'session_replaced'
                    && observedKey === key) options.onUnverified?.();
                throw error;
            } finally { if (flight?.promise === promise) flight = null; }
        }
        async function checkNow() {
            const { data, error } = await client.auth.getSession();
            if (error) { options.onUnverified?.(); throw failure('session_check_unavailable'); }
            if (!data?.session) { observe(null); return null; }
            return ensure(data.session);
        }
        function clear() { observe(null); stopWatch(); }
        return { keyOf, observe, ensure, checkNow, clear };
    }
    root.FociSessionGuard = Object.freeze({ create, keyOf });
})(typeof window === 'undefined' ? globalThis : window);
