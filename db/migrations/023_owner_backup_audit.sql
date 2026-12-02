-- An owner can download a full backup of their own business and restore it into an
-- empty business. Both are written to the administration history. The history
-- holds who did it and how many records, never a record.
ALTER TABLE audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_action_check CHECK
 (action IN ('farm.created','farm.updated','user.created','user.status','user.password','user.permissions','security.delete-code','farm.deleted',
  'platform.backup-token','platform.maintenance','platform.sign-out','account.backup','account.restore'));
