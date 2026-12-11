const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-admin-password",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const env = (key: string) => {
  const value = Deno.env.get(key);
  if (!value) throw new Error(`Missing ${key} function secret`);
  return value;
};

async function readRecord() {
  const url = env("SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const response = await fetch(
    `${url}/rest/v1/store_state?id=eq.main&select=record`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  if (!response.ok) throw new Error("Could not read store data");
  const rows = await response.json();
  return rows[0]?.record ?? null;
}

async function writeRecord(record: Record<string, unknown>) {
  const url = env("SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const response = await fetch(`${url}/rest/v1/store_state?on_conflict=id`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify([{ id: "main", record, updated_at: new Date().toISOString() }]),
  });
  if (!response.ok) throw new Error("Could not save store data");
}

function publicRecord(record: Record<string, any> | null) {
  if (!record) return null;
  return {
    products: Array.isArray(record.products) ? record.products : [],
    categories: Array.isArray(record.categories) ? record.categories : [],
    rates: record.rates ?? {},
    communes: record.communes ?? {},
    settings: {
      announce: record.settings?.announce ?? {},
      badges: record.settings?.badges ?? [],
      whatsapp: record.settings?.whatsapp ?? "",
    },
  };
}

function validText(value: unknown, max: number) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

async function notifyTelegram(record: Record<string, any>, order: Record<string, any>) {
  const token = record.settings?.tgToken;
  const chat = record.settings?.tgChat;
  if (typeof token !== "string" || !token || typeof chat !== "string" || !chat) return;
  const lines = [
    `🛒 طلب جديد ${order.id}`,
    `الاسم: ${order.name}`,
    `الهاتف: ${order.phone}`,
    `المنتج: ${order.pname}`,
    `الكمية: ${order.qty}`,
    `المجموع: ${order.total}`,
    `الولاية: ${order.wilName}`,
    `البلدية: ${order.com}`,
  ];
  try {
    const response = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: lines.join("\n") }),
    });
    if (!response.ok) console.error("Telegram order notification failed");
  } catch (error) {
    console.error("Telegram order notification failed", error);
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const url = new URL(request.url);
    const isAdmin = request.headers.get("x-admin-password") === env("ADMIN_PASSWORD");

    if (request.method === "GET") {
      if (url.searchParams.get("admin") === "1" && !isAdmin) {
        return json({ error: "Unauthorized" }, 401);
      }
      const record = await readRecord();
      return json({
        record: url.searchParams.get("admin") === "1" ? record ?? {} : publicRecord(record),
      });
    }

    if (request.method === "PUT") {
      if (!isAdmin) return json({ error: "Unauthorized" }, 401);
      const body = await request.json();
      if (!body?.record || typeof body.record !== "object" || Array.isArray(body.record)) {
        return json({ error: "Invalid store data" }, 400);
      }
      await writeRecord(body.record);
      return json({ ok: true });
    }

    if (request.method === "POST") {
      const body = await request.json();
      if (body?.action !== "order" || !body.order || typeof body.order !== "object") {
        return json({ error: "Invalid request" }, 400);
      }
      const record = await readRecord();
      if (!record) return json({ error: "Store is not configured yet" }, 503);

      const input = body.order;
      const product = record.products?.find((item: any) => item.id === input.pid);
      const quantity = Number(input.qty);
      const wilaya = Number(input.wil);
      const phone = String(input.phone ?? "").replace(/[\s.-]/g, "");
      const rate = record.rates?.[wilaya];
      const deliveryType = input.dt === "desk" ? "desk" : "home";
      if (
        !product || !product.stock || !Number.isInteger(quantity) || quantity < 1 || quantity > 99 ||
        !validText(input.name, 120) || !/^0[567]\d{8}$/.test(phone) ||
        !Number.isInteger(wilaya) || !validText(input.com, 120) ||
        !validText(input.addr, 300) || !rate || !rate[`${deliveryType}On`]
      ) {
        return json({ error: "تعذّر التحقق من الطلب. راجع بيانات المنتج والتوصيل." }, 400);
      }

      const unit = Number(product.price);
      const shipping = Number(rate[deliveryType]);
      if (!Number.isFinite(unit) || unit <= 0 || !Number.isFinite(shipping) || shipping < 0) {
        return json({ error: "بيانات السعر أو التوصيل غير صالحة." }, 400);
      }
      record.seq = (Number(record.seq) || 0) + 1;
      const order = {
        id: `SK-${String(record.seq).padStart(4, "0")}`,
        ts: Date.now(),
        status: "جديد",
        pid: product.id,
        pname: product.name?.ar || product.name?.fr || product.name?.en || "",
        unit,
        qty: quantity,
        name: input.name.trim(),
        phone,
        wil: wilaya,
        wilName: String(input.wilName ?? "").slice(0, 100),
        com: input.com.trim(),
        addr: input.addr.trim(),
        dt: deliveryType,
        note: typeof input.note === "string" ? input.note.trim().slice(0, 500) : "",
        ship: shipping,
        total: unit * quantity + shipping,
      };
      record.orders = Array.isArray(record.orders) ? record.orders : [];
      record.orders.unshift(order);
      await writeRecord(record);
      await notifyTelegram(record, order);
      return json({ order, seq: record.seq });
    }

    return json({ error: "Method not allowed" }, 405);
  } catch (error) {
    console.error(error);
    return json({ error: "Server error" }, 500);
  }
});
