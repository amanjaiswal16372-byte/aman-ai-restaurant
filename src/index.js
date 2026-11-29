const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Owner-Pin"
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json"
    }
  });
}

function makeOrderCode() {
  return "A1-" + crypto.randomUUID().slice(0, 8).toUpperCase();
}

function ownerAuthorized(request, env) {
  const pin = request.headers.get("X-Owner-Pin");
  return Boolean(env.OWNER_PIN && pin === env.OWNER_PIN);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // API health check
      if (path === "/api/health" && request.method === "GET") {
        return response({
          status: "ONLINE",
          name: "A1 RESTAURANT API",
          database: "CONNECTED"
        });
      }

      // Create customer order
      if (path === "/api/orders" && request.method === "POST") {
        const data = await request.json();

        const {
          name,
          phone,
          mode,
          tableNumber,
          address,
          items
        } = data;

        if (!name || !phone || !mode || !Array.isArray(items) || items.length === 0) {
          return response({ error: "Missing customer or order details" }, 400);
        }

        if (!["restaurant", "delivery"].includes(mode)) {
          return response({ error: "Invalid order mode" }, 400);
        }

        if (mode === "restaurant" && !tableNumber) {
          return response({ error: "Table number required" }, 400);
        }

        if (mode === "delivery" && !address) {
          return response({ error: "Delivery address required" }, 400);
        }

        let total = 0;

        for (const item of items) {
          const price = Number(item.price);
          const quantity = Number(item.quantity);

          if (
            !item.name ||
            !Number.isFinite(price) ||
            !Number.isInteger(quantity) ||
            price < 0 ||
            quantity < 1 ||
            quantity > 100
          ) {
            return response({ error: "Invalid order item" }, 400);
          }

          total += price * quantity;
        }

        const customer = await env.DB.prepare(
          "INSERT INTO customers (name, phone) VALUES (?, ?)"
        ).bind(name, phone).run();

        const customerId = customer.meta.last_row_id;
        const orderCode = makeOrderCode();

        const order = await env.DB.prepare(`
          INSERT INTO orders
          (order_code, customer_id, order_mode, table_number,
           delivery_address, total_amount)
          VALUES (?, ?, ?, ?, ?, ?)
        `).bind(
          orderCode,
          customerId,
          mode,
          mode === "restaurant" ? tableNumber : null,
          mode === "delivery" ? address : null,
          total
        ).run();

        const orderId = order.meta.last_row_id;

        const statements = items.map(item =>
          env.DB.prepare(`
            INSERT INTO order_items
            (order_id, item_name, quantity, price)
            VALUES (?, ?, ?, ?)
          `).bind(
            orderId,
            item.name,
            Number(item.quantity),
            Number(item.price)
          )
        );

        await env.DB.batch(statements);

        return response({
          success: true,
          message: "Order placed successfully",
          orderCode,
          total
        }, 201);
      }

      // Customer order tracking
      if (path.startsWith("/api/orders/") && request.method === "GET") {
        const code = path.split("/").pop();

        const order = await env.DB.prepare(`
          SELECT orders.*, customers.name, customers.phone
          FROM orders
          JOIN customers ON customers.id = orders.customer_id
          WHERE orders.order_code = ?
        `).bind(code).first();

        if (!order) {
          return response({ error: "Order not found" }, 404);
        }

        const items = await env.DB.prepare(`
          SELECT item_name, quantity, price
          FROM order_items WHERE order_id = ?
        `).bind(order.id).all();

        return response({
          order,
          items: items.results
        });
      }

      // Create customer request
      if (path === "/api/requests" && request.method === "POST") {
        const data = await request.json();

        if (!data.customerId || !data.request) {
          return response({ error: "Customer ID and request required" }, 400);
        }

        const result = await env.DB.prepare(`
          INSERT INTO customer_requests
          (customer_id, order_id, request)
          VALUES (?, ?, ?)
        `).bind(
          data.customerId,
          data.orderId || null,
          data.request
        ).run();

        return response({
          success: true,
          requestId: result.meta.last_row_id
        }, 201);
      }

      // Owner: view all orders
      if (path === "/api/owner/orders" && request.method === "GET") {
        if (!ownerAuthorized(request, env)) {
          return response({ error: "Unauthorized" }, 401);
        }

        const orders = await env.DB.prepare(`
          SELECT orders.*, customers.name, customers.phone
          FROM orders
          JOIN customers ON customers.id = orders.customer_id
          ORDER BY orders.id DESC
        `).all();

        return response({ orders: orders.results });
      }

      // Owner: update order status
      if (path.startsWith("/api/owner/orders/") && request.method === "PATCH") {
        if (!ownerAuthorized(request, env)) {
          return response({ error: "Unauthorized" }, 401);
        }

        const orderId = path.split("/").pop();
        const data = await request.json();

        const allowedStatuses = [
          "Order received",
          "Preparing",
          "Ready",
          "Out for delivery",
          "Delivered",
          "Cancelled"
        ];

        if (!allowedStatuses.includes(data.status)) {
          return response({ error: "Invalid status" }, 400);
        }

        await env.DB.prepare(
          "UPDATE orders SET status = ? WHERE id = ?"
        ).bind(data.status, orderId).run();

        return response({ success: true, status: data.status });
      }

      // Owner: view customer requests
      if (path === "/api/owner/requests" && request.method === "GET") {
        if (!ownerAuthorized(request, env)) {
          return response({ error: "Unauthorized" }, 401);
        }

        const requests = await env.DB.prepare(`
          SELECT customer_requests.*, customers.name, customers.phone
          FROM customer_requests
          JOIN customers ON customers.id = customer_requests.customer_id
          ORDER BY customer_requests.id DESC
        `).all();

        return response({ requests: requests.results });
      }

      return response({ error: "API route not found" }, 404);

    } catch (error) {
      return response({
        error: "Server error",
        message: error.message
      }, 500);
    }
  }
};
