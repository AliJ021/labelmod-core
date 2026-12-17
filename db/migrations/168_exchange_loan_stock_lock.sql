-- The existing inventory.lock_stock creates and locks this exact balance row
-- until the transaction ends. The application role can read but cannot take
-- another FOR UPDATE lock on the protected balance table directly.
BEGIN;
CREATE OR REPLACE FUNCTION sales.move_exchange_loan(p_id uuid,p_actor uuid,p_back boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  item sales.exchange_loan%ROWTYPE;
  c sales.open_exchange%ROWTYPE;
  src uuid; dst uuid; moved inventory.movement_result;
BEGIN
  SELECT * INTO STRICT item FROM sales.exchange_loan WHERE id=p_id FOR UPDATE;
  SELECT * INTO STRICT c FROM sales.open_exchange WHERE id=item.case_id FOR UPDATE;
  IF c.closed_at IS NOT NULL OR item.returned_at IS NOT NULL OR
    (NOT p_back AND EXISTS (SELECT FROM inventory.stock_movement WHERE ref_type='exchange_loan' AND ref_id=p_id))
    THEN RAISE EXCEPTION 'این تحویل قبلاً تعیین تکلیف شده است'; END IF;
  src:=CASE WHEN p_back THEN c.custody_id ELSE c.warehouse_id END;
  dst:=CASE WHEN p_back THEN c.warehouse_id ELSE c.custody_id END;
  PERFORM inventory.lock_stock(item.variation_id,src);
  IF NOT EXISTS(SELECT FROM inventory.stock_balance WHERE variation_id=item.variation_id AND warehouse_id=src
    AND on_hand-reserved>=1) THEN RAISE EXCEPTION 'موجودی آزاد کافی نیست'; END IF;
  moved:=inventory.apply_movement(item.variation_id,src,-1,'transfer_out','exchange_loan',p_id,p_actor);
  PERFORM inventory.apply_movement(item.variation_id,dst,1,'transfer_in','exchange_loan',p_id,p_actor,
    p_unit_cost=>moved.unit_cost,p_value_delta=>-moved.value_delta);
  IF p_back THEN UPDATE sales.exchange_loan SET returned_at=now() WHERE id=p_id; END IF;
END $$;
COMMIT;
