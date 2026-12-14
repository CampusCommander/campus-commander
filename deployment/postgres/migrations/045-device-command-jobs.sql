-- The command family of the job execution design (sections 2.3, 4.2, 5.5, 6.2, 7.2, and 14 slice
-- 6b). The command type joins the start table of slice 5 and the family ruling of 2026-12-12: every
-- per-type value sits in `cc.job_type_kinds`, and `cc.create_job` of 043 reads that table.
--
-- The card asked for a `CREATE OR REPLACE` of `cc.create_job` with a `deviceCommand` CASE branch.
-- Slice 7a merged first and replaced that body with one table read (043-sync-by-id-jobs.sql:46), so
-- this migration inserts the type row instead. Every other value of the kind, the prefix, the
-- number sequence, the permission, and the coverage action follows the status row of 044.
--
-- Conventions follow 040, 042, and 044: SECURITY DEFINER with the fixed search path, a fence on
-- p_customer before every other read, and errors that raise SQLSTATE 22023.
-- No table, column, or function holds an entity value or a file body (design 4.3).

-- Design 7.2 and card 6b scope item 5. The kind, the prefix, and the number sequence are those of
-- today's command preview (017-device-write-jobs.sql:6, 032-job-planner.sql:106-107).
-- The command family runs `issueCommands`, then the poll loop of `pollCommands`. `coverage_action`
-- admits the start through the effective device read coverage, and the array stays the declared
-- permission of the type. A command has no payload, so no option names a field.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action)
  VALUES('deviceCommand','device-command','device','CMD','cc.job_number_cmd',
    ARRAY['devices:bulk-actions'],'jobs:manage','devices:read');
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='deviceCommand' AND
      k.kind='device-command' AND k.display_prefix='CMD' AND k.coverage_action='devices:read')<>1 THEN
    RAISE EXCEPTION 'The device command type row is missing.';
  END IF;
END
$$;