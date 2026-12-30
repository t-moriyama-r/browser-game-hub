-- つないだ人が、同じ名前の一時の表を作っても、本物の台帳を数える。
ALTER FUNCTION check_ledger_balance() SET search_path = pg_catalog, public, pg_temp;
