const express = require("express");
const router = express.Router();
const db = require("../db");
const auditLog = require("../utils/auditLogger");
const verifyToken = require("../middleware/AuthMiddlewares");
const allowRoles = require("../middleware/roleMiddleware");

const isAdminRole = (role) => role === "SUPER_ADMIN" || role === "ADMIN";

let barSchemaReady = null;
const ensureBarSchema = () => {
  if (!barSchemaReady) {
    const addCol = (col) =>
      db
        .promise()
        .query(`ALTER TABLE bar_products ADD COLUMN ${col} TINYINT DEFAULT 0`)
        .catch((e) => {
          if (e.code !== "ER_DUP_FIELDNAME") throw e;
        });

    barSchemaReady = Promise.all([
      addCol("entree_locked"),
      addCol("sold_locked"),
      db.promise().query(`
        CREATE TABLE IF NOT EXISTS bar_edit_requests (
          id INT NOT NULL AUTO_INCREMENT,
          product_id INT NOT NULL,
          date DATE NOT NULL,
          field VARCHAR(20) NOT NULL,
          old_value DECIMAL(12,2) NOT NULL DEFAULT 0,
          new_value DECIMAL(12,2) NOT NULL DEFAULT 0,
          status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
          requested_by INT DEFAULT NULL,
          username VARCHAR(255) DEFAULT NULL,
          reviewed_by VARCHAR(255) DEFAULT NULL,
          reviewed_at TIMESTAMP NULL DEFAULT NULL,
          created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `),
    ]).catch((err) => {
      barSchemaReady = null;
      throw err;
    });
  }
  return barSchemaReady;
};

// =====================================================
// HELPER FUNCTION – CALCULATE VALUES
// =====================================================
function processAndReturn(rows, res) {
  const products = rows.map((p) => {
    const opening_stock = Number(p.opening_stock) || 0;
    const entree = Number(p.entree) || 0;
    const sold = Number(p.sold) || 0;
    const price = Number(p.price) || 0;
    const initial_price = Number(p.initial_price) || 0;

    const total_stock = opening_stock + entree;
    const closing_stock = Math.max(total_stock - sold, 0);
    const total_sold = sold * price;
    const profit = sold * (price - initial_price);

    return {
      ...p,
      total_stock,
      closing_stock,
      total_sold,
      profit,
    };
  });

  const totalEarned = products.reduce(
    (sum, p) => sum + p.total_sold,
    0
  );

  res.json({ products, totalEarned });
}

// =====================================================
// GET PRODUCTS BY DATE
// AUTO CREATE NEXT DAY FROM YESTERDAY CLOSING
// =====================================================
router.get("/", async (req, res) => {
  const { date } = req.query;

  if (!date) {
    return res.status(400).json({ message: "Date is required" });
  }

  try {
    await ensureBarSchema();
  } catch (e) {
    return res.status(500).json({ message: "Failed to initialize bar schema" });
  }

  // 1️⃣ Check if date already exists
  db.query(
    "SELECT * FROM bar_products WHERE date = ? ORDER BY id DESC",
    [date],
    (err, rows) => {
      if (err) return res.status(500).json(err);

      if (rows.length > 0) {
        return processAndReturn(rows, res);
      }

      // 2️⃣ Get yesterday
      const yesterday = new Date(date);
      yesterday.setDate(yesterday.getDate() - 1);
      const yDate = yesterday.toISOString().split("T")[0];

      db.query(
        "SELECT * FROM bar_products WHERE date = ?",
        [yDate],
        (err2, yesterdayRows) => {
          if (err2) return res.status(500).json(err2);

          if (yesterdayRows.length === 0) {
            return res.json({ products: [], totalEarned: 0 });
          }

          // 3️⃣ Create new day from yesterday closing
          const insertValues = yesterdayRows.map((p) => {
            const closing_stock =
              (Number(p.opening_stock) || 0) +
              (Number(p.entree) || 0) -
              (Number(p.sold) || 0);

            return [
              p.name,
              Number(p.initial_price) || 0,
              Number(p.price) || 0,
              closing_stock > 0 ? closing_stock : 0,
              0,
              0,
              date,
            ];
          });

          db.query(
            `INSERT INTO bar_products
             (name, initial_price, price, opening_stock, entree, sold, date)
             VALUES ?`,
            [insertValues],
            (err3) => {
              if (err3) return res.status(500).json(err3);

              db.query(
                "SELECT * FROM bar_products WHERE date = ? ORDER BY id DESC",
                [date],
                (err4, newRows) => {
                  if (err4) return res.status(500).json(err4);
                  processAndReturn(newRows, res);
                }
              );
            }
          );
        }
      );
    }
  );
});

// =====================================================
// ADD PRODUCT
// =====================================================
router.post("/", (req, res) => {
  const { name, initial_price, price, opening_stock, date } = req.body;

  if (!name || !date) {
    return res.status(400).json({ message: "Name and date required" });
  }

  db.query(
    `INSERT INTO bar_products
     (name, initial_price, price, opening_stock, entree, sold, date)
     VALUES (?, ?, ?, ?, 0, 0, ?)`,
    [
      name,
      Number(initial_price) || 0,
      Number(price) || 0,
      Number(opening_stock) || 0,
      date,
    ],
    (err, result) => {
      if (err) return res.status(500).json(err);

      auditLog(req, { 
        action_type: 'Add Product', 
        product_name: name, 
        after_val: `Opening Stock: ${opening_stock || 0}` 
      });

      res.json({
        message: "Product added successfully",
        id: result.insertId,
      });
    }
  );
});

// =====================================================
// UPDATE ENTREE
// =====================================================
router.put("/entree/:id", verifyToken, async (req, res) => {
  const { entree, date, lock } = req.body;
  const { id } = req.params;

  if (entree == null || !date) {
    return res.status(400).json({ message: "Entree and date required" });
  }

  try {
    await ensureBarSchema();
    const [selRows] = await db
      .promise()
      .query("SELECT name, entree, entree_locked, is_locked FROM bar_products WHERE id = ? AND date = ?", [id, date]);
    const old = selRows && selRows.length > 0 ? selRows[0] : null;
    if (!old) return res.status(404).json({ message: "Product not found for this date" });

    const admin = isAdminRole(req.user?.role);
    if (!admin && (old.entree_locked || old.is_locked)) {
      return res.status(403).json({ message: "Stock In is locked. Request an edit for admin approval." });
    }

    const shouldLock = !admin || Boolean(lock) ? 1 : old.entree_locked || 0;
    await db
      .promise()
      .query("UPDATE bar_products SET entree = ?, entree_locked = ? WHERE id = ? AND date = ?", [
        Number(entree),
        shouldLock,
        id,
        date,
      ]);

    if (old.entree != entree) {
      auditLog(req, {
        action_type: "Update Stock In",
        product_name: old.name,
        before_val: old.entree,
        after_val: entree,
      });
    }

    res.json({ message: "Entree updated successfully", entree_locked: shouldLock });
  } catch (err) {
    console.error("Update entree error:", err);
    res.status(500).json({ message: "Failed to update entree" });
  }
});

// =====================================================
// UPDATE SOLD
// =====================================================
router.put("/sold/:id", verifyToken, async (req, res) => {
  const { sold, date, lock } = req.body;
  const { id } = req.params;

  if (sold == null || !date) {
    return res.status(400).json({ message: "Sold and date required" });
  }

  try {
    await ensureBarSchema();
    const [selRows] = await db
      .promise()
      .query("SELECT name, sold, sold_locked, is_locked FROM bar_products WHERE id = ? AND date = ?", [id, date]);
    const old = selRows && selRows.length > 0 ? selRows[0] : null;
    if (!old) return res.status(404).json({ message: "Product not found for this date" });

    const admin = isAdminRole(req.user?.role);
    if (!admin && (old.sold_locked || old.is_locked)) {
      return res.status(403).json({ message: "Sold is locked. Request an edit for admin approval." });
    }

    const shouldLock = !admin || Boolean(lock) ? 1 : old.sold_locked || 0;
    await db
      .promise()
      .query("UPDATE bar_products SET sold = ?, sold_locked = ? WHERE id = ? AND date = ?", [
        Number(sold),
        shouldLock,
        id,
        date,
      ]);

    if (old.sold != sold) {
      auditLog(req, {
        action_type: "Update Sold",
        product_name: old.name,
        before_val: old.sold,
        after_val: sold,
      });
    }

    res.json({ message: "Sold updated successfully", sold_locked: shouldLock });
  } catch (err) {
    console.error("Update sold error:", err);
    res.status(500).json({ message: "Failed to update sold" });
  }
});

// =====================================================
// BAR EDIT REQUESTS (LOCKED STOCK IN / SOLD APPROVALS)
// =====================================================
router.get("/edit-requests", verifyToken, async (req, res) => {
  const { status, date } = req.query;
  try {
    await ensureBarSchema();
    let sql = `
      SELECT r.*, DATE_FORMAT(r.date, '%Y-%m-%d') AS date, p.name AS product_name
      FROM bar_edit_requests r
      LEFT JOIN bar_products p ON p.id = r.product_id
      WHERE 1=1
    `;
    const params = [];
    if (status) {
      sql += " AND r.status = ?";
      params.push(status);
    }
    if (date) {
      sql += " AND r.date = ?";
      params.push(date);
    }
    sql += " ORDER BY r.created_at DESC, r.id DESC";
    const [rows] = await db.promise().query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error("Get bar edit requests error:", err);
    res.status(500).json({ message: "Failed to load edit requests" });
  }
});

router.post("/edit-requests", verifyToken, async (req, res) => {
  const { product_id, date, field, old_value, new_value } = req.body;
  if (!product_id || !date || !["entree", "sold"].includes(field) || new_value == null || Number(new_value) < 0) {
    return res.status(400).json({ message: "Valid product_id, date, field (entree|sold), and new_value are required" });
  }

  try {
    await ensureBarSchema();
    const [existing] = await db
      .promise()
      .query(
        "SELECT id FROM bar_edit_requests WHERE product_id = ? AND date = ? AND field = ? AND status = 'PENDING'",
        [product_id, date, field]
      );
    if (existing.length > 0) {
      return res.status(400).json({ message: "A pending edit request already exists for this field." });
    }

    const username = req.user?.username || req.user?.name || "Staff";
    const [result] = await db
      .promise()
      .query(
        `INSERT INTO bar_edit_requests (product_id, date, field, old_value, new_value, status, requested_by, username)
         VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
        [product_id, date, field, Number(old_value) || 0, Number(new_value), req.user?.userId || req.user?.id || null, username]
      );

    res.json({ message: "Edit request submitted", id: result.insertId });
  } catch (err) {
    console.error("Create bar edit request error:", err);
    res.status(500).json({ message: "Failed to create edit request" });
  }
});

router.put("/edit-requests/:id/approve", verifyToken, allowRoles(["SUPER_ADMIN", "ADMIN"]), async (req, res) => {
  const { id } = req.params;
  try {
    await ensureBarSchema();
    const [rows] = await db.promise().query("SELECT * FROM bar_edit_requests WHERE id = ?", [id]);
    if (rows.length === 0) return res.status(404).json({ message: "Edit request not found" });
    const reqRow = rows[0];
    if (reqRow.status !== "PENDING") {
      return res.status(400).json({ message: "Edit request has already been reviewed" });
    }

    const col = reqRow.field === "entree" ? "entree" : "sold";
    const lockCol = reqRow.field === "entree" ? "entree_locked" : "sold_locked";
    const dateStr = reqRow.date instanceof Date ? reqRow.date.toISOString().split("T")[0] : String(reqRow.date).split("T")[0];

    await db
      .promise()
      .query(`UPDATE bar_products SET ${col} = ?, ${lockCol} = 1 WHERE id = ? AND date = ?`, [
        Number(reqRow.new_value),
        reqRow.product_id,
        dateStr,
      ]);

    const reviewer = req.user?.username || req.user?.name || "Admin";
    await db
      .promise()
      .query("UPDATE bar_edit_requests SET status = 'APPROVED', reviewed_by = ?, reviewed_at = NOW() WHERE id = ?", [
        reviewer,
        id,
      ]);

    const [prodRows] = await db.promise().query("SELECT name FROM bar_products WHERE id = ?", [reqRow.product_id]);
    auditLog(req, {
      action_type: reqRow.field === "entree" ? "Approve Stock In Edit" : "Approve Sold Edit",
      product_name: prodRows[0]?.name || `Product #${reqRow.product_id}`,
      before_val: reqRow.old_value,
      after_val: reqRow.new_value,
    });

    res.json({ message: "Edit request approved and value updated" });
  } catch (err) {
    console.error("Approve bar edit request error:", err);
    res.status(500).json({ message: "Failed to approve edit request" });
  }
});

router.put("/edit-requests/:id/reject", verifyToken, allowRoles(["SUPER_ADMIN", "ADMIN"]), async (req, res) => {
  const { id } = req.params;
  try {
    await ensureBarSchema();
    const [rows] = await db.promise().query("SELECT * FROM bar_edit_requests WHERE id = ?", [id]);
    if (rows.length === 0) return res.status(404).json({ message: "Edit request not found" });
    if (rows[0].status !== "PENDING") {
      return res.status(400).json({ message: "Edit request has already been reviewed" });
    }

    const reviewer = req.user?.username || req.user?.name || "Admin";
    await db
      .promise()
      .query("UPDATE bar_edit_requests SET status = 'REJECTED', reviewed_by = ?, reviewed_at = NOW() WHERE id = ?", [
        reviewer,
        id,
      ]);

    res.json({ message: "Edit request rejected" });
  } catch (err) {
    console.error("Reject bar edit request error:", err);
    res.status(500).json({ message: "Failed to reject edit request" });
  }
});

// =====================================================
// UPDATE STOCK (ENTREE + SOLD) - OLD/UNUSED?
// =====================================================
router.put("/stock/:id", (req, res) => {
  const { entree, sold, date } = req.body;
  const { id } = req.params;

  if (!date) {
    return res.status(400).json({ message: "Date required" });
  }

  db.query("SELECT name, entree, sold FROM bar_products WHERE id = ? AND date = ?", [id, date], (selErr, selRows) => {
    const old = selRows && selRows.length > 0 ? selRows[0] : null;

    db.query(
      `UPDATE bar_products
       SET entree = ?, sold = ?
       WHERE id = ? AND date = ?`,
      [
        Number(entree) || 0,
        Number(sold) || 0,
        id,
        date,
      ],
      (err) => {
        if (err) return res.status(500).json(err);
        
        if (old) {
          let changes = [];
          if (old.entree != entree) changes.push(`Stock In: ${old.entree} -> ${entree}`);
          if (old.sold != sold) changes.push(`Sold: ${old.sold} -> ${sold}`);
          if (changes.length > 0) {
            auditLog(req, { 
              action_type: 'Update Stock', 
              product_name: old.name, 
              after_val: changes.join(', ') 
            });
          }
        }
        
        res.json({ message: "Stock updated successfully" });
      }
    );
  });
});

// =====================================================
// UPDATE PRICE ONLY
// =====================================================
router.put("/price/:id", (req, res) => {
  const { initial_price, price, date } = req.body;
  const { id } = req.params;

  if (!date) {
    return res.status(400).json({ message: "Date required" });
  }

  db.query("SELECT name, initial_price, price FROM bar_products WHERE id = ? AND date = ?", [id, date], (selErr, selRows) => {
    const old = selRows && selRows.length > 0 ? selRows[0] : null;

    db.query(
      `UPDATE bar_products
       SET initial_price = ?, price = ?
       WHERE id = ? AND date = ?`,
      [
        Number(initial_price) || 0,
        Number(price) || 0,
        id,
        date,
      ],
      (err) => {
        if (err) return res.status(500).json(err);
        
        if (old) {
          let changes = [];
          if (old.initial_price != initial_price) changes.push(`Cost: ${old.initial_price} -> ${initial_price}`);
          if (old.price != price) changes.push(`Price: ${old.price} -> ${price}`);
          if (changes.length > 0) {
            auditLog(req, { 
              action_type: 'Update Prices', 
              product_name: old.name, 
              after_val: changes.join(', ') 
            });
          }
        }
        
        res.json({ message: "Price updated successfully" });
      }
    );
  });
});

// =====================================================
// EDIT PRODUCT (NAME + COST + SELLING + OPENING STOCK)
// =====================================================
router.put("/edit/:id", (req, res) => {
  const { name, initial_price, price, opening_stock, date } = req.body;
  const { id } = req.params;

  if (!name || !date) {
    return res.status(400).json({ message: "Name and date required" });
  }

  db.query("SELECT * FROM bar_products WHERE id = ? AND date = ?", [id, date], (selErr, selRows) => {
    const old = selRows && selRows.length > 0 ? selRows[0] : null;

    db.query(
      `UPDATE bar_products
       SET name = ?, 
           initial_price = ?, 
           price = ?, 
           opening_stock = ?
       WHERE id = ? AND date = ?`,
      [
        name,
        Number(initial_price) || 0,
        Number(price) || 0,
        Number(opening_stock) || 0,
        id,
        date,
      ],
      (err) => {
        if (err) return res.status(500).json(err);

        if (old) {
          let changes = [];
          if (old.name !== name) changes.push(`Name: ${old.name} -> ${name}`);
          if (old.opening_stock != opening_stock) changes.push(`Opening Stock: ${old.opening_stock} -> ${opening_stock}`);
          if (old.initial_price != initial_price) changes.push(`Cost: ${old.initial_price} -> ${initial_price}`);
          if (old.price != price) changes.push(`Price: ${old.price} -> ${price}`);
          
          if (changes.length > 0) {
            auditLog(req, { 
              action_type: 'Edit Product', 
              product_name: old.name, 
              after_val: changes.join(', ') 
            });
          }
        }

        res.json({ message: "Product updated successfully" });
      }
    );
  });
});

// =====================================================
// DELETE PRODUCT
// =====================================================
router.delete("/:id", (req, res) => {
  const { id } = req.params;
  db.query("SELECT name FROM bar_products WHERE id = ?", [id], (selErr, selRows) => {
    const name = selRows && selRows.length > 0 ? selRows[0].name : "Unknown";
    
    db.query("DELETE FROM bar_products WHERE id = ?", [id], (err) => {
      if (err) return res.status(500).json(err);
      
      auditLog(req, { 
        action_type: 'Delete Product', 
        product_name: name 
      });
      res.json({ message: "Product deleted successfully" });
    });
  });
});

// =====================================================
// GET STATS - DAY, WEEK, MONTH, YEAR TOTALS
// =====================================================
router.get("/stats/timePeriods", (req, res) => {
  const today = new Date();
  const todayStr = today.toISOString().split("T")[0];
  
  // Week: last 7 days
  const weekStart = new Date(today);
  weekStart.setDate(weekStart.getDate() - 6);
  const weekStartStr = weekStart.toISOString().split("T")[0];
  
  // Month: current month
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  const monthStartStr = monthStart.toISOString().split("T")[0];
  
  // Year: current year
  const yearStart = new Date(today.getFullYear(), 0, 1);
  const yearStartStr = yearStart.toISOString().split("T")[0];

  // Day total
  db.query(
    "SELECT SUM(sold * price) AS total FROM bar_products WHERE date = ?",
    [todayStr],
    (err1, dayResult) => {
      if (err1) return res.status(500).json(err1);
      const dayTotal = dayResult[0]?.total || 0;

      // Week total
      db.query(
        "SELECT SUM(sold * price) AS total FROM bar_products WHERE date >= ? AND date <= ?",
        [weekStartStr, todayStr],
        (err2, weekResult) => {
          if (err2) return res.status(500).json(err2);
          const weekTotal = weekResult[0]?.total || 0;

          // Month total
          db.query(
            "SELECT SUM(sold * price) AS total FROM bar_products WHERE date >= ? AND date <= ?",
            [monthStartStr, todayStr],
            (err3, monthResult) => {
              if (err3) return res.status(500).json(err3);
              const monthTotal = monthResult[0]?.total || 0;

              // Year total
              db.query(
                "SELECT SUM(sold * price) AS total FROM bar_products WHERE date >= ? AND date <= ?",
                [yearStartStr, todayStr],
                (err4, yearResult) => {
                  if (err4) return res.status(500).json(err4);
                  const yearTotal = yearResult[0]?.total || 0;

                  res.json({
                    day: Number(dayTotal) || 0,
                    week: Number(weekTotal) || 0,
                    month: Number(monthTotal) || 0,
                    year: Number(yearTotal) || 0,
                  });
                }
              );
            }
          );
        }
      );
    }
  );
});

module.exports = router;