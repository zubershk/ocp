-- ============================================================
-- 058_add_stock_quantity_to_menu_items.sql
-- Add stock_quantity column to menu_items for inventory tracking.
-- Existing items default to 0; index supports low-stock queries.
-- ============================================================

ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS stock_quantity INT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_menu_items_stock_quantity ON menu_items(stock_quantity);
