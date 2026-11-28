-- Runs as SYSDBA in CDB$ROOT.
--
-- Nothing is created here: an application context and the trusted package that
-- writes it must live in the *same* container. A package created in the root
-- is a local root object, and the PDB cannot resolve it (`PLS-00201`), so the
-- context would be unwritable (`ORA-01031`). The context and its package are
-- therefore created inside the PDB by oracle-pdb-sysdba.sql.
--
-- This file only removes leftovers from the earlier root-scoped design, so a
-- database that ran it before is cleaned up.

begin
  execute immediate 'drop context anygrest';
exception
  when others then
    if sqlcode not in (-1383, -1380, -4043, -4045) then raise; end if;
end;
/
begin
  execute immediate 'drop package sys.anygrest_ctx_pkg';
exception
  when others then
    if sqlcode not in (-4043, -942) then raise; end if;
end;
/

exit
