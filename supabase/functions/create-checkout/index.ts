import Stripe from "npm:stripe@18.5.0";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const SITE = "https://focielemzesek.com";
const ORIGINS = new Set([SITE, "https://www.focielemzesek.com"]);
const INTEGRATION = "foci_checkout_v1";
const PRIVATE_PERSON_POLICY_VERSION = "private_person_v1_2026_11_15";

function env(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error("configuration_missing");
  return value;
}

function objectId(value: any): string | null {
  return typeof value === "string" ? value : value?.id ?? null;
}

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get("origin");
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  };
  if (origin && ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  const reply = (status: number, result: string, extra = {}) =>
    Response.json({ result, ...extra }, { status, headers });

  if (origin && !ORIGINS.has(origin)) return reply(403, "origin_not_allowed");
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return reply(405, "method_not_allowed");

  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Bearer [^\s]+$/i.test(authorization)) return reply(401, "login_required");

  let stage = "configuration";
  try {
    const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    stage = "authentication";
    const { data: auth, error: authError } = await db.auth.getUser(
      authorization.replace(/^Bearer /i, ""),
    );
    if (authError || !auth.user || auth.user.is_anonymous || !auth.user.email) {
      return reply(401, "login_required");
    }
    stage = "current_web_session";
    const userDb = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: authorization } },
    });
    const activeSession = await userDb.rpc("is_current_web_session");
    if (activeSession.error || typeof activeSession.data !== "boolean") return reply(503, "session_check_unavailable");
    if (activeSession.data !== true) return reply(401, "session_replaced");
    const userId = auth.user.id;
    const email = auth.user.email.trim();
    check(/^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(email), "account_email_invalid");

    stage = "request";
    const bodyText = await request.text();
    if (bodyText.length > 2048) return reply(413, "request_too_large");
    let body;
    try { body = JSON.parse(bodyText); } catch { return reply(400, "invalid_json"); }
    if (body?.terms_accepted !== true || body?.privacy_accepted !== true) {
      return reply(400, "consent_required");
    }
    if (body?.private_person_accepted !== true) {
      return reply(400, "private_person_required");
    }

    stage = "private_person_consent";
    const privateConsent = await db.rpc("record_private_person_consent", {
      p_user_id: userId,
      p_policy_version: PRIVATE_PERSON_POLICY_VERSION,
    });
    if (privateConsent.error) throw privateConsent.error;
    check(privateConsent.data === true, "private_person_consent_not_recorded");

    stage = "stripe_configuration";
    const stripeKey = env("STRIPE_SECRET_KEY");
    check(stripeKey.startsWith("sk_live_"), "live_key_required");
    const stripe = new Stripe(stripeKey, {
      httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 2, timeout: 15000,
    });
    const priceId = env("STRIPE_PRICE_ID");
    const price = await stripe.prices.retrieve(priceId);
    check(price.livemode && price.active && price.currency === "huf" &&
      price.unit_amount === 799900 && price.recurring?.interval === "month" &&
      price.recurring.interval_count === 1, "price_invalid");

    stage = "account";
    const profile = await db.from("profiles").select("id").eq("id", userId).maybeSingle();
    if (profile.error) throw profile.error;
    check(profile.data?.id === userId, "profile_missing");
    const subscription = await db.from("subscriptions").select("stripe_subscription_id,stripe_customer_id")
      .eq("user_id", userId).maybeSingle();
    if (subscription.error) throw subscription.error;
    // Csak a végleg lezárt előfizetés után lehet új, próba nélküli Checkout.
    let previousSubscription: Stripe.Subscription | null = null;
    if (subscription.data?.stripe_subscription_id) {
      const existing = await stripe.subscriptions.retrieve(subscription.data.stripe_subscription_id);
      check(existing.livemode && objectId(existing.customer) === subscription.data.stripe_customer_id,
        "existing_subscription_mismatch");
      if (!["canceled", "incomplete_expired"].includes(existing.status)) {
        return reply(409, "subscription_already_exists", { subscription_status: existing.status });
      }
      previousSubscription = existing;
    }

    stage = "reservation";
    const readRegistration = async () => {
      const response = await db.from("checkout_registrations").select("*")
        .eq("user_id", userId).single();
      if (response.error) throw response.error;
      return response.data;
    };
    let registration;
    if (previousSubscription) {
      const lookup = await db.from("checkout_registrations").select("*")
        .eq("user_id", userId).maybeSingle();
      if (lookup.error) throw lookup.error;
      const previousRegistration = lookup.data;
      const sameRenewal = previousRegistration?.checkout_kind === "renewal" &&
        previousRegistration.previous_subscription_id === previousSubscription.id;
      if (!sameRenewal) {
        // Egy régi, bizonytalan kísérletet nem írunk felül. A mentett munkamenetnek
        // igazoltan befejezettnek és a lezárt előfizetéshez tartozónak kell lennie.
        if (previousRegistration) {
          check(Boolean(previousRegistration.stripe_session_id), "checkout_requires_review");
          const oldSession = await stripe.checkout.sessions.retrieve(previousRegistration.stripe_session_id);
          check(oldSession.livemode && oldSession.mode === "subscription" &&
            oldSession.status === "complete" &&
            objectId(oldSession.subscription) === previousSubscription.id &&
            objectId(oldSession.customer) === subscription.data.stripe_customer_id &&
            oldSession.client_reference_id === userId &&
            oldSession.metadata?.supabase_user_id === userId &&
            oldSession.metadata?.integration === INTEGRATION &&
            oldSession.metadata?.checkout_attempt_id === previousRegistration.attempt_id,
            "checkout_requires_review");
          const marked = await db.from("checkout_registrations").update({
            state: "complete", updated_at: new Date().toISOString(),
          }).eq("user_id", userId).eq("attempt_id", previousRegistration.attempt_id)
            .eq("stripe_session_id", oldSession.id).select("user_id");
          if (marked.error) throw marked.error;
          if (marked.data?.length !== 1) return reply(409, "retry_request");
        }
        const reserved = await db.rpc("begin_paid_checkout", {
          p_user_id: userId,
          p_previous_subscription_id: previousSubscription.id,
          p_customer_id: subscription.data.stripe_customer_id,
          p_email: email,
          p_expected_attempt: previousRegistration?.attempt_id ?? null,
          p_expected_session: previousRegistration?.stripe_session_id ?? null,
        });
        if (reserved.error) throw reserved.error;
        if (!reserved.data) return reply(409, "retry_request");
      }
      registration = await readRegistration();
      check(registration.checkout_kind === "renewal" &&
        registration.previous_subscription_id === previousSubscription.id &&
        registration.stripe_customer_id === subscription.data.stripe_customer_id,
        "reservation_changed");
    } else {
      const inserted = await db.from("checkout_registrations").upsert({
        user_id: userId, checkout_email: email,
        stripe_customer_id: subscription.data?.stripe_customer_id ?? null,
      }, { onConflict: "user_id", ignoreDuplicates: true });
      if (inserted.error) throw inserted.error;
      registration = await readRegistration();
      check((registration.checkout_kind ?? "initial") === "initial", "checkout_requires_review");
    }
    const isRenewal = registration.checkout_kind === "renewal";
    const checkoutDetails = {
      checkout_kind: isRenewal ? "renewal" : "initial",
      trial_days: isRenewal ? 0 : 3,
    };
    const saveSession = async (session: Stripe.Checkout.Session) => {
      check(session.livemode && session.mode === "subscription" &&
        session.client_reference_id === userId &&
        session.metadata?.supabase_user_id === userId &&
        session.metadata?.integration === INTEGRATION &&
        session.metadata?.checkout_attempt_id === registration.attempt_id &&
        objectId(session.customer) === registration.stripe_customer_id &&
        (!isRenewal || (session.metadata?.checkout_kind === "renewal" &&
          session.metadata?.previous_subscription_id === registration.previous_subscription_id)),
        "checkout_binding_invalid");
      check(["open", "complete", "expired"].includes(session.status ?? ""), "checkout_state_invalid");
      const result = await db.from("checkout_registrations").update({
        stripe_session_id: session.id, state: session.status,
        updated_at: new Date().toISOString(),
      }).eq("user_id", userId).eq("attempt_id", registration.attempt_id).select("user_id");
      if (result.error) throw result.error;
      check(result.data?.length === 1, "reservation_changed");
    };
    const sessionResponse = (session: Stripe.Checkout.Session) => {
      if (session.status === "complete") return reply(200, "checkout_completed", checkoutDetails);
      check(session.status === "open" && typeof session.url === "string", "checkout_not_open");
      const url = new URL(session.url);
      check(url.protocol === "https:" && url.hostname === "checkout.stripe.com", "checkout_url_invalid");
      return reply(200, "checkout_ready", { url: session.url, ...checkoutDetails });
    };

    // Egy nyitott munkamenetet újra felhasználunk. Újat csak a Stripe által
    // igazoltan lejárt munkamenet után lehet indítani.
    stage = "existing_checkout";
    if (registration.stripe_session_id) {
      const session = await stripe.checkout.sessions.retrieve(registration.stripe_session_id);
      await saveSession(session);
      if (session.status !== "expired") return sessionResponse(session);
      const rotated = await db.rpc("restart_expired_checkout", {
        p_user_id: userId, p_attempt_id: registration.attempt_id, p_session_id: session.id,
      });
      if (rotated.error) throw rotated.error;
      if (!rotated.data) return reply(409, "retry_request");
      registration = await readRegistration();
    }

    stage = "customer";
    if (!registration.stripe_customer_id) {
      // A Stripe idempotenciakulcsának elévülése után bizonytalan állapotban
      // nem készítünk automatikusan új ügyfelet.
      check(Date.now() - Date.parse(registration.attempt_started_at) < 23 * 3600000,
        "checkout_requires_review");
      const customer = await stripe.customers.create({
        email: registration.checkout_email,
        metadata: { supabase_user_id: userId, integration: INTEGRATION },
      }, { idempotencyKey: `foci-customer-${userId}` });
      check(customer.livemode, "customer_invalid");
      const saved = await db.from("checkout_registrations").update({
        stripe_customer_id: customer.id, updated_at: new Date().toISOString(),
      }).eq("user_id", userId).eq("attempt_id", registration.attempt_id)
        .is("stripe_customer_id", null).select("user_id");
      if (saved.error) throw saved.error;
      registration = await readRegistration();
      check(registration.stripe_customer_id === customer.id, "customer_changed");
    }
    const customer = await stripe.customers.retrieve(registration.stripe_customer_id);
    check(!customer.deleted && customer.livemode, "customer_invalid");
    check(!customer.metadata?.supabase_user_id || customer.metadata.supabase_user_id === userId,
      "customer_binding_invalid");

    // Előző, elveszett HTTP-válasz esetén a létrejött Checkoutot keressük.
    stage = "checkout_recovery";
    const sessions = await stripe.checkout.sessions.list({ customer: customer.id, limit: 100 });
    const recovered = sessions.data.find((session) =>
      session.metadata?.checkout_attempt_id === registration.attempt_id &&
      session.metadata?.supabase_user_id === userId);
    if (recovered) {
      await saveSession(recovered);
      if (recovered.status === "expired") return reply(409, "retry_request");
      return sessionResponse(recovered);
    }
    check(!sessions.has_more, "checkout_requires_review");

    stage = "subscription_history";
    const history = await stripe.subscriptions.list({
      customer: customer.id, status: "all", limit: isRenewal ? 100 : 1,
    });
    if (isRenewal) {
      check(!history.has_more, "checkout_requires_review");
      const blocking = history.data.find((item) =>
        !["canceled", "incomplete_expired"].includes(item.status));
      if (blocking) return reply(409, "subscription_already_exists", {
        subscription_status: blocking.status,
      });
      check(history.data.some((item) => item.id === registration.previous_subscription_id),
        "checkout_requires_review");
    } else if (history.data.length > 0) {
      return reply(409, "subscription_already_exists", {
        subscription_status: history.data[0].status,
      });
    }
    check(Date.now() - Date.parse(registration.attempt_started_at) < 25 * 60000,
      "checkout_requires_review");

    stage = "checkout_creation";
    const metadata = {
      integration: INTEGRATION, supabase_user_id: userId,
      checkout_attempt_id: registration.attempt_id,
      ...(isRenewal ? {
        checkout_kind: "renewal",
        previous_subscription_id: registration.previous_subscription_id,
      } : {}),
    };
    const session = await stripe.checkout.sessions.create({
      mode: "subscription", customer: customer.id, client_reference_id: userId,
      adaptive_pricing: { enabled: false },
      line_items: [{ price: priceId, quantity: 1 }],
      payment_method_types: ["card"], payment_method_collection: "always",
      billing_address_collection: "required", customer_update: { name: "auto", address: "auto" },
      locale: "hu", metadata,
      subscription_data: {
        ...(isRenewal ? {} : {
          trial_period_days: 3,
          trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
        }), metadata,
      },
      expires_at: Math.floor(Date.parse(registration.checkout_expires_at) / 1000),
      success_url: `${SITE}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE}/?checkout=cancelled`,
    }, { idempotencyKey: `foci-${isRenewal ? "renewal" : "checkout"}-${registration.attempt_id}` });
    await saveSession(session);
    return sessionResponse(session);
  } catch (error) {
    // Nem naplózunk tokent, emailcímet vagy Stripe-választ.
    const reason = error instanceof Error && /^[a-z_]{1,60}$/.test(error.message)
      ? error.message : "processing_error";
    console.error("Checkout request failed", { stage, reason });
    return reply(503, reason === "checkout_requires_review" ? reason : "checkout_retry_required");
  }
});

