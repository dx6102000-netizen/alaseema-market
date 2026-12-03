const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });

const text = (value, max = 500) => String(value ?? "").trim().slice(0, max);
const num = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

async function setting(env, key, fallback) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row?.value ?? fallback;
}

function isAdmin(request, env) {
  const token = request.headers.get("authorization") || "";
  return Boolean(env.ADMIN_TOKEN) && token === `Bearer ${env.ADMIN_TOKEN}`;
}

async function requireAdmin(request, env) {
  if (!isAdmin(request, env)) return json({ error: "غير مصرح بالدخول" }, 401);
  return null;
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;

  if (method === "GET" && path === "/api/health") {
    return json({ ok: true, store: env.STORE_NAME || "العاصمة ماركت – ليبيا" });
  }

  if (method === "GET" && path === "/api/categories") {
    const { results } = await env.DB.prepare(
      "SELECT id, name FROM categories WHERE active = 1 ORDER BY sort_order, name"
    ).all();
    return json(results);
  }

  if (method === "GET" && path === "/api/products") {
    const category = url.searchParams.get("category");
    const search = text(url.searchParams.get("q"), 80);
    let sql = `SELECT p.id, p.name, p.description, p.price, p.image_url, p.stock, p.featured,
               c.name AS category_name
               FROM products p LEFT JOIN categories c ON c.id = p.category_id
               WHERE p.active = 1`;
    const binds = [];
    if (category && category !== "all") { sql += " AND p.category_id = ?"; binds.push(num(category)); }
    if (search) { sql += " AND (p.name LIKE ? OR p.description LIKE ?)"; binds.push(`%${search}%`, `%${search}%`); }
    sql += " ORDER BY p.featured DESC, p.id DESC";
    const { results } = await env.DB.prepare(sql).bind(...binds).all();
    return json(results);
  }

  if (method === "POST" && path === "/api/orders") {
    const paused = await setting(env, "orders_paused", "false");
    if (paused === "true") return json({ error: "استقبال الطلبات متوقف مؤقتاً. يرجى المحاولة لاحقاً." }, 409);

    let body;
    try { body = await request.json(); } catch { return json({ error: "بيانات الطلب غير صالحة" }, 400); }

    const customer = body.customer || {};
    const fullName = text(customer.full_name, 100);
    const phone = text(customer.phone, 30);
    const area = text(customer.area, 100);
    const address = text(customer.address, 300);
    const landmark = text(customer.landmark, 200);
    const method = body.delivery_method === "pickup" ? "pickup" : "delivery";
    if (!fullName || !phone || !area || !address) {
      return json({ error: "يرجى إكمال الاسم ورقم الهاتف والمنطقة والعنوان" }, 400);
    }
    if (!Array.isArray(body.items) || body.items.length === 0) {
      return json({ error: "السلة فارغة" }, 400);
    }

    const ids = [...new Set(body.items.map(x => num(x.id)).filter(x => x > 0))];
    if (!ids.length) return json({ error: "لا توجد منتجات صالحة في السلة" }, 400);

    const placeholders = ids.map(() => "?").join(",");
    const { results: products } = await env.DB.prepare(
      `SELECT id, name, price, stock, active FROM products WHERE id IN (${placeholders}) AND active = 1`
    ).bind(...ids).all();
    const productMap = new Map(products.map(p => [p.id, p]));
    const cleanItems = [];
    let subtotal = 0;

    for (const item of body.items) {
      const id = num(item.id);
      const qty = Math.max(1, Math.min(99, Math.floor(num(item.quantity, 1))));
      const product = productMap.get(id);
      if (!product) return json({ error: "أحد المنتجات لم يعد متاحاً. حدّث الصفحة وحاول مجدداً." }, 409);
      if (product.stock > 0 && qty > product.stock) {
        return json({ error: `الكمية المتاحة من ${product.name} هي ${product.stock}` }, 409);
      }
      cleanItems.push({ id, name: product.name, price: product.price, quantity: qty });
      subtotal += product.price * qty;
    }

    let deliveryFee = 0;
    if (method === "delivery") {
      const fee = num(await setting(env, "delivery_fee", env.DELIVERY_FEE || "15"), 15);
      const minimum = num(await setting(env, "free_delivery_minimum", env.FREE_DELIVERY_MINIMUM || "50"), 50);
      const freeEnabled = await setting(env, "free_delivery_enabled", env.FREE_DELIVERY_ENABLED || "false");
      deliveryFee = freeEnabled === "true" && subtotal >= minimum ? 0 : fee;
    }
    const total = Math.round((subtotal + deliveryFee) * 100) / 100;
    const addressSnapshot = JSON.stringify({ area, address, landmark });
    const customerNote = text(body.note, 500);

    await env.DB.prepare(`
      INSERT INTO customers (full_name, phone, area, address, landmark, updated_at)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(phone) DO UPDATE SET
      full_name=excluded.full_name, area=excluded.area, address=excluded.address,
      landmark=excluded.landmark, updated_at=CURRENT_TIMESTAMP
    `).bind(fullName, phone, area, address, landmark).run();

    const savedCustomer = await env.DB.prepare("SELECT id FROM customers WHERE phone = ?").bind(phone).first();
    const orderNumber = `AS${Date.now().toString().slice(-8)}`;
    const result = await env.DB.prepare(`
      INSERT INTO orders (order_number, customer_id, items_json, subtotal, delivery_fee, total,
        delivery_method, address_snapshot, customer_note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(orderNumber, savedCustomer.id, JSON.stringify(cleanItems), subtotal, deliveryFee,
      total, method, addressSnapshot, customerNote).run();

    return json({
      ok: true, order_id: result.meta.last_row_id, order_number: orderNumber,
      subtotal, delivery_fee: deliveryFee, total, items: cleanItems,
      whatsapp_number: env.WHATSAPP_NUMBER || "0945000537"
    }, 201);
  }

  if (path.startsWith("/api/admin/")) {
    const denied = await requireAdmin(request, env);
    if (denied) return denied;

    if (method === "GET" && path === "/api/admin/orders") {
      const { results } = await env.DB.prepare(`
        SELECT o.*, c.full_name, c.phone, c.area, c.address, c.landmark
        FROM orders o JOIN customers c ON c.id = o.customer_id
        ORDER BY o.id DESC LIMIT 300
      `).all();
      return json(results.map(o => ({ ...o, items: JSON.parse(o.items_json || "[]"),
        address_data: JSON.parse(o.address_snapshot || "{}") })));
    }

    if (method === "PATCH" && path.startsWith("/api/admin/orders/")) {
      let body; try { body = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
      const status = text(body.status, 30);
      const allowed = ["new", "accepted", "preparing", "out_for_delivery", "completed", "cancelled"];
      if (!allowed.includes(status)) return json({ error: "حالة الطلب غير صحيحة" }, 400);
      const id = num(path.split("/").pop());
      await env.DB.prepare("UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(status, id).run();
      return json({ ok: true });
    }

    if (method === "GET" && path === "/api/admin/products") {
      const { results } = await env.DB.prepare("SELECT * FROM products ORDER BY id DESC").all();
      return json(results);
    }

    if ((method === "POST" || method === "PUT") && path === "/api/admin/products") {
      let b; try { b = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
      const name = text(b.name, 150), price = num(b.price, -1);
      if (!name || price < 0) return json({ error: "اسم المنتج والسعر مطلوبان" }, 400);
      const values = [name, text(b.description, 500), price, text(b.image_url, 1000),
        b.category_id ? num(b.category_id) : null, Math.max(0, Math.floor(num(b.stock))), b.active === false ? 0 : 1,
        b.featured ? 1 : 0];
      if (method === "POST") {
        const r = await env.DB.prepare(`INSERT INTO products
          (name, description, price, image_url, category_id, stock, active, featured)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(...values).run();
        return json({ ok: true, id: r.meta.last_row_id }, 201);
      }
      const id = num(b.id);
      if (!id) return json({ error: "رقم المنتج مطلوب للتعديل" }, 400);
      await env.DB.prepare(`UPDATE products SET name=?, description=?, price=?, image_url=?,
        category_id=?, stock=?, active=?, featured=? WHERE id=?`).bind(...values, id).run();
      return json({ ok: true });
    }

    if (method === "DELETE" && path.startsWith("/api/admin/products/")) {
      const id = num(path.split("/").pop());
      await env.DB.prepare("UPDATE products SET active = 0 WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }

    if (method === "GET" && path === "/api/admin/settings") {
      const keys = ["delivery_fee", "free_delivery_minimum", "free_delivery_enabled", "orders_paused"];
      const out = {};
      for (const key of keys) out[key] = await setting(env, key, "");
      return json(out);
    }

    if (method === "PUT" && path === "/api/admin/settings") {
      let b; try { b = await request.json(); } catch { return json({ error: "بيانات غير صالحة" }, 400); }
      const allowed = ["delivery_fee", "free_delivery_minimum", "free_delivery_enabled", "orders_paused"];
      for (const key of allowed) {
        if (b[key] !== undefined) {
          const value = ["free_delivery_enabled", "orders_paused"].includes(key)
            ? (b[key] === true || b[key] === "true" ? "true" : "false")
            : String(Math.max(0, num(b[key])));
          await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(key, value).run();
        }
      }
      return json({ ok: true });
    }
  }

  return json({ error: "المسار غير موجود" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await handleApi(request, env); }
      catch (err) {
        return json({ error: "حدث خطأ في الخادم", detail: env.ENVIRONMENT === "development" ? String(err) : undefined }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};
