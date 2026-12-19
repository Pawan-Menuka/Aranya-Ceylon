"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { useAuth } from "../AuthContext";
import { AdminShell } from "./AdminShell";
import { AdminGate } from "./AdminGate";
import { ADMIN } from "@/lib/admin-data";
import { DEMO_MODE } from "@/lib/demo";
import { SessionRetry } from "../SessionRetry";
import { getDashboard, type DashboardData } from "@/lib/api/admin";
import type { SecondFactor } from "@/lib/api/auth";

// Only one of these seven sections is ever visible at a time (the hash
// router below renders exactly one per `route`), but they were all imported
// statically, so every admin page load shipped and parsed all seven's JS up
// front regardless of which one was actually shown (perf audit #9). Splitting
// them means each one's code loads only the first time its route is visited.
// No `loading` fallback is set (renders nothing while the chunk fetches)
// rather than introducing new placeholder UI — this app's admin visuals are
// hand-designed and not to be added to as a side effect of a perf fix.
const AdminDashboard = dynamic(() => import("./AdminDashboard").then((m) => m.AdminDashboard));
const AdminOrders = dynamic(() => import("./AdminOrders").then((m) => m.AdminOrders));
const AdminProducts = dynamic(() => import("./AdminProducts").then((m) => m.AdminProducts));
const AdminBlog = dynamic(() => import("./AdminBlog").then((m) => m.AdminBlog));
const AdminRecipes = dynamic(() => import("./AdminRecipes").then((m) => m.AdminRecipes));
const AdminGifts = dynamic(() => import("./AdminGifts").then((m) => m.AdminGifts));
const AdminAudit = dynamic(() => import("./AdminAudit").then((m) => m.AdminAudit));
const AdminSecurity = dynamic(() => import("./AdminSecurity").then((m) => m.AdminSecurity));

// Aranya Ceylon — ADMIN app: role gate + hash router (ported from Admin.html).
// Standalone full-screen shell (no storefront navbar/footer). Reuses the root
// session; offline it falls back to a local demo session granted by the gate.


const VALID_ROUTES = ["dashboard", "orders", "products", "blog", "recipes", "gifts", "audit", "security"];

function BootSplash() {
  return (
    <div className="admin">
      <div className="ad-boot">
        <div style={{ textAlign: "center", fontFamily: "var(--font-display)", color: "var(--brand)", fontSize: 22, fontWeight: 600, letterSpacing: ".02em" }}>
          Aranya Ceylon · Admin
        </div>
      </div>
    </div>
  );
}

function AdminConsole() {
  const { user, loading, signIn, signOut, demo, sessionError } = useAuth();

  // local demo-admin session — set by the gate when there is no real admin
  // (offline / the storefront demo signs in as CUSTOMER, not ADMIN).
  const [demoAdmin, setDemoAdmin] = React.useState<{ name: string; email: string } | null>(null);
  const [gateError, setGateError] = React.useState<string | null>(null);
  // signIn flips the shared `loading` flag; without this the gate would be swapped
  // for the boot splash mid-attempt and lose what was typed, including the
  // two-factor step (same cause as audit #40 on the account page).
  const [signingIn, setSigningIn] = React.useState(false);

  const isRealAdmin = !!user && (user.role === "ADMIN" || user.role === "SUPERADMIN");
  const authed = isRealAdmin || !!demoAdmin;

  // Real orders-awaiting-fulfilment count for the nav badge (was hardcoded to 18
  // — BUG-20). Stays 0 (badge hidden) offline / in demo, rather than fabricated.
  const [dashboard, setDashboard] = React.useState<DashboardData | null>(null);
  React.useEffect(() => {
    if (!isRealAdmin) {
      setDashboard(null);
      return;
    }
    let alive = true;
    getDashboard()
      .then((d) => { if (alive) setDashboard(d); })
      .catch(() => { if (alive) setDashboard(null); });
    return () => { alive = false; };
  }, [isRealAdmin]);

  // hash router (only relevant once authed)
  const [route, setRoute] = React.useState("dashboard");
  React.useEffect(() => {
    const initial = (typeof window !== "undefined" && (window.location.hash.replace("#", "") || localStorage.getItem("ad_route"))) || "dashboard";
    if (VALID_ROUTES.includes(initial)) setRoute(initial);
  }, []);
  React.useEffect(() => {
    if (!authed) return;
    localStorage.setItem("ad_route", route);
    if (window.location.hash.replace("#", "") !== route) window.history.replaceState(null, "", "#" + route);
    window.scrollTo(0, 0);
  }, [route, authed]);
  React.useEffect(() => {
    const onHash = () => { const r = window.location.hash.replace("#", ""); if (r && VALID_ROUTES.includes(r)) setRoute(r); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Resolves "code" when the account has two-factor on and needs a code (audit #41).
  const onEnter = React.useCallback(async (email: string, password: string, second?: SecondFactor): Promise<"code" | void> => {
    setGateError(null);
    setSigningIn(true);
    try {
      const { user: signedInUser, demo: isDemo } = await signIn(email, password, second);
      if (isDemo) {
        // Backend unreachable. Only grant a local demo admin session when demo
        // mode is explicitly enabled — otherwise anyone could enter the console
        // with any password when the API is down (SEC-08).
        if (DEMO_MODE) {
          setDemoAdmin({ name: email.split("@")[0].replace(/\W/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || ADMIN.user.name, email });
        } else {
          setGateError("The admin service is unavailable right now. Please try again shortly.");
        }
      } else if (signedInUser.role !== "ADMIN" && signedInUser.role !== "SUPERADMIN") {
        // Authenticated but not an admin — deny access and sign back out
        await signOut();
        setGateError("Your account doesn't have console access. Contact a SUPERADMIN.");
      }
      // If real ADMIN/SUPERADMIN: isRealAdmin will be true on the next render → authed
    } catch (error) {
      // Only a 401 means bad credentials. Rate limiting, an unverified email or
      // a server error used to be reported as a wrong password too.
      const status = (error as { status?: number })?.status;
      const code = ((error as { payload?: { code?: unknown } })?.payload?.code) as string | undefined;
      if (code === "TWO_FACTOR_REQUIRED") return "code";
      setGateError(code === "INVALID_TWO_FACTOR_CODE"
        ? "That code is not valid. Check your authenticator app and try again."
        : status === 401
          ? "Invalid email or password."
          : (error as Error)?.message || "Sign-in failed. Please try again.");
    } finally {
      setSigningIn(false);
    }
  }, [signIn, signOut]);

  const onSignOut = React.useCallback(async () => {
    setDemoAdmin(null);
    try { await signOut(); } catch { /* ignore */ }
    window.location.hash = "";
  }, [signOut]);

  if (loading && !signingIn) return <BootSplash />;
  if (sessionError) return <SessionRetry />;
  if (!authed) return <AdminGate onEnter={onEnter} error={gateError} />;

  const go = (r: string) => setRoute(r);
  const name = isRealAdmin ? user!.name : demoAdmin?.name;
  const initials = name ? name.split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase() : undefined;
  const role: "ADMIN" | "SUPERADMIN" | "DEMO" = user?.role === "SUPERADMIN"
    ? "SUPERADMIN"
    : isRealAdmin ? "ADMIN" : "DEMO";
  const pendingCount = dashboard?.orders?.pendingFulfilment ?? 0;

  return (
    <AdminShell route={route} setRoute={setRoute} pendingCount={pendingCount} onSignOut={onSignOut} userName={name} userInitials={initials} userRole={role}>
      {route === "dashboard" && <AdminDashboard go={go} live={dashboard} />}
      {route === "orders" && <AdminOrders />}
      {route === "products" && <AdminProducts />}
      {route === "blog" && <AdminBlog />}
      {route === "recipes" && <AdminRecipes />}
      {route === "gifts" && <AdminGifts />}
      {route === "audit" && <AdminAudit />}
      {route === "security" && <AdminSecurity demo={!isRealAdmin} />}
    </AdminShell>
  );
}

export function AdminApp() {
  return <AdminConsole />;
}
