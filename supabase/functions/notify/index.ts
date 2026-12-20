// Mi Planner · notificaciones push
// - Genera sus propias claves VAPID la primera vez y las guarda en app_keys (solo accesible con service role).
// - action:"publicKey" → devuelve la clave pública para suscribirse.
// - action:"test"      → manda una notificación de prueba a los dispositivos del usuario que llama.
// - action:"tick"      → la llama el cron cada hora; manda el resumen de la mañana o de la noche según la hora de Chile.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function vapid() {
  const { data } = await sb.from("app_keys").select("value").eq("id", "vapid").maybeSingle();
  if (data?.value?.publicKey) return data.value as { publicKey: string; privateKey: string };
  const k = webpush.generateVAPIDKeys();
  await sb.from("app_keys").upsert({ id: "vapid", value: k });
  return k;
}
const TZ = "America/Santiago";
const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const hourCL = (d: Date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hour12: false }).format(d)) % 24;

async function sendTo(subs: any[], msg: Record<string, unknown>) {
  let ok = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(msg), { TTL: 6 * 3600, urgency: "normal" });
      ok++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await sb.from("push_subs").delete().eq("endpoint", s.endpoint);
    }
  }
  return ok;
}
const list = (a: string[], n = 3) => a.slice(0, n).join(", ") + (a.length > n ? ` y ${a.length - n} más` : "");

function morning(docs: Record<string, any>, today: string, tomorrow: string, p: any) {
  const lines: string[] = [];
  if (p.tasks !== false) {
    const tasks = (docs.tasks?.items || []).filter((t: any) => !t.done && t.due);
    const evs = docs.agenda?.events || [];
    const late = tasks.filter((t: any) => t.due < today).map((t: any) => t.title);
    const tHoy = tasks.filter((t: any) => t.due === today).map((t: any) => t.title);
    const tMan = tasks.filter((t: any) => t.due === tomorrow).map((t: any) => t.title);
    const eHoy = evs.filter((e: any) => e.date === today).map((e: any) => (e.time ? e.time + " " : "") + e.title);
    const eMan = evs.filter((e: any) => e.date === tomorrow).map((e: any) => (e.time ? e.time + " " : "") + e.title);
    if (eHoy.length) lines.push("Hoy: " + list(eHoy));
    if (tHoy.length) lines.push("Vence hoy: " + list(tHoy));
    if (late.length) lines.push("Atrasadas: " + list(late, 2));
    if (eMan.length) lines.push("Mañana: " + list(eMan));
    if (tMan.length) lines.push("Vence mañana: " + list(tMan));
  }
  if (p.mind !== false) lines.push("Tu skill corta y el problema del día te esperan en Mente.");
  if (!lines.length) return null;
  const name = docs.meta?.name ? `, ${docs.meta.name}` : "";
  return { title: `Buenos días${name}`, body: lines.join("\n"), url: "./#inicio", tag: "manana" };
}
function evening(docs: Record<string, any>, today: string, p: any) {
  const lines: string[] = [];
  if (p.habits !== false) {
    const pend = (docs.habits?.items || []).filter((h: any) => !(h.log || {})[today]).map((h: any) => h.name);
    if (pend.length) lines.push(`Te ${pend.length === 1 ? "falta 1 hábito" : `faltan ${pend.length} hábitos`}: ${list(pend)}.`);
  }
  if (p.mind !== false && !(docs.meta?.math?.days || {})[today]) lines.push("Todavía puedes hacer el problema del día.");
  if (!lines.length) return null;
  return { title: "Antes de dormir", body: lines.join("\n"), url: lines[0].startsWith("Te falta") ? "./#habitos" : "./#mente", tag: "noche" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const body = await req.json().catch(() => ({}));
  const k = await vapid();
  webpush.setVapidDetails("mailto:avivallo@ing.ucsc.cl", k.publicKey, k.privateKey);
  const action = body.action || "tick";

  if (action === "publicKey") return json({ publicKey: k.publicKey });

  if (action === "test") {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data } = await sb.auth.getUser(token);
    if (!data?.user) return json({ error: "Inicia sesión primero" }, 401);
    const { data: subs } = await sb.from("push_subs").select("*").eq("user_id", data.user.id);
    const n = await sendTo(subs || [], { title: "Mi Planner", body: "¡Listo! Las notificaciones funcionan en este dispositivo.", url: "./#inicio", tag: "prueba" });
    return json({ sent: n, devices: (subs || []).length });
  }

  // tick: lo llama el cron cada hora. Cada resumen se manda una sola vez por día.
  const now = new Date();
  const today = ymd(now), tomorrow = ymd(new Date(now.getTime() + 864e5)), h = hourCL(now);
  const { data: subs } = await sb.from("push_subs").select("*");
  const byUser = new Map<string, any[]>();
  for (const s of subs || []) byUser.set(s.user_id, [...(byUser.get(s.user_id) || []), s]);
  let sent = 0;
  for (const [uid, us] of byUser) {
    const { data: rows } = await sb.from("planner_docs").select("name,data").eq("user_id", uid);
    const docs: Record<string, any> = {};
    for (const r of rows || []) docs[r.name] = r.data;
    const p = { mHour: 8, eHour: 21, ...(docs.meta?.notif || {}) };
    if (p.off) continue;
    const slot = h === Number(p.mHour) ? "m" : h === Number(p.eHour) ? "e" : null;
    if (!slot) continue;
    const key = `sent:${uid}:${today}:${slot}`;
    const { data: done } = await sb.from("app_keys").select("id").eq("id", key).maybeSingle();
    if (done) continue;
    const msg = slot === "m" ? morning(docs, today, tomorrow, p) : evening(docs, today, p);
    await sb.from("app_keys").upsert({ id: key, value: { d: today } });
    if (msg) sent += await sendTo(us, msg);
  }
  await sb.from("app_keys").delete().like("id", "sent:%").neq("value->>d", today);
  return json({ hour: h, users: byUser.size, sent });
});
