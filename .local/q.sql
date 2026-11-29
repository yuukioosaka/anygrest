select table_name, column_name, data_type
from information_schema.columns
where table_schema = 'test'
  and data_type in ('bigint', 'numeric', 'bytea', 'timestamp with time zone', 'timestamp without time zone')
order by data_type, table_name
limit 40;
