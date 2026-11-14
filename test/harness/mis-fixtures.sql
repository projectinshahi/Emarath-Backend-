-- R1 runtime fixtures (MIS read-only), applied by mis-scope.cjs to a disposable clone of the
-- harness template after fixtures.cjs has created the ten accounts. Fixed ids, so every run and
-- both builds see the same rows. Disposable databases only: never run against a shared one.
--
--   Pipelines: "Lead Pipeline" and "Open B" (All users); "R1 Restricted" (Specific, granted to the
--              harness Sales Agent only, so closed to MIS).
--   Leads:     open, restricted, archived-with-order, a cross-pipeline duplicate, an unassigned one,
--              and one order in every Logistics status; Delivered orders carry an accounts record.
--   Calls:     recording links on open, restricted and archived leads.
--   Audit:     events on open, restricted and archived leads, and one tied to no lead.
--   Activities and one saved filter owned by the Sales Agent.

INSERT INTO pipelines (id, name, is_default, access_mode, updated_at) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'Lead Pipeline', true,  'ALL_USERS', now()),
  ('a0000000-0000-4000-8000-000000000002', 'Open B',        false, 'ALL_USERS', now()),
  ('a0000000-0000-4000-8000-000000000003', 'R1 Restricted', false, 'SPECIFIC',  now());

INSERT INTO pipeline_permissions (id, pipeline_id, permission_type, user_id)
SELECT 'a0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000003', 'USER', id
  FROM users WHERE email = 'harness.sales-agent@harness.test';

INSERT INTO stages (id, pipeline, name, color, position, is_closed, outcome, updated_at)
SELECT md5(p.name || s.name)::uuid, p.name, s.name, '#888888', s.position, s.closed, s.outcome, now()
  FROM (VALUES ('Lead Pipeline'), ('Open B'), ('R1 Restricted')) AS p(name)
 CROSS JOIN (VALUES ('NEW', 0, false, NULL), ('WON', 1, true, 'WON'), ('LOST', 2, true, 'LOST'))
       AS s(name, position, closed, outcome);

-- Leads: (id suffix, name, pipeline, status, archived, assignee email or NULL, duplicate of)
INSERT INTO leads (id, name, primary_phone, status, pipeline, deleted_at, duplicate_of_id, updated_at)
VALUES
  ('b0000000-0000-4000-8000-000000000001', 'R1 Open One',             '+971500000001', 'NEW', 'Lead Pipeline', NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000002', 'R1 Open Two',             '+971500000002', 'NEW', 'Open B',        NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000003', 'R1 Restricted Lead',      '+971500000003', 'NEW', 'R1 Restricted', NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000004', 'R1 Archived With Order',  '+971500000004', 'WON', 'Lead Pipeline', now(), NULL, now()),
  ('b0000000-0000-4000-8000-000000000005', 'R1 Delivered Open',       '+971500000005', 'WON', 'Lead Pipeline', NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000006', 'R1 Restricted Delivered', '+971500000006', 'WON', 'R1 Restricted', NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000007', 'R1 Duplicate Restricted', '+971500000001', 'NEW', 'R1 Restricted', NULL,
     'b0000000-0000-4000-8000-000000000001', now()),
  ('b0000000-0000-4000-8000-000000000008', 'R1 Order Initial',        '+971500000008', 'WON', 'Lead Pipeline', NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000009', 'R1 Order QC Verified',    '+971500000009', 'WON', 'Lead Pipeline', NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000010', 'R1 Order QC Rejected',    '+971500000010', 'WON', 'Lead Pipeline', NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000011', 'R1 Order Dispatched',     '+971500000011', 'WON', 'Open B',        NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000012', 'R1 Order Cancelled',      '+971500000012', 'WON', 'Open B',        NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000013', 'R1 Order RTO',            '+971500000013', 'WON', 'Open B',        NULL,  NULL, now()),
  ('b0000000-0000-4000-8000-000000000014', 'R1 Unassigned',           '+971500000014', 'NEW', 'Open B',        NULL,  NULL, now());

-- Every lead but the unassigned one: the Sales Agent (Team A); the Open B ones: the Sales Manager.
INSERT INTO lead_assignments (id, lead_id, user_id, updated_at)
SELECT md5('assign' || l.id::text)::uuid, l.id, u.id, now()
  FROM leads l
  JOIN users u ON u.email = CASE WHEN l.pipeline = 'Open B'
                                 THEN 'harness.sales-manager@harness.test'
                                 ELSE 'harness.sales-agent@harness.test' END
 WHERE l.id::text LIKE 'b0000000-%' AND l.name <> 'R1 Unassigned';

INSERT INTO logistics_orders
  (id, lead_id, status, converted_at, customer_name, primary_phone, order_value, awb_number, delivered_at, updated_at)
SELECT ('c' || substr(l.id::text, 2))::uuid, l.id, o.status::"LogisticsStatus", now(), l.name, l.primary_phone, 100,
       CASE WHEN o.status IN ('DISPATCHED', 'DELIVERED', 'RTO') THEN 'R1AWB' || right(l.id::text, 4) END,
       CASE WHEN o.status = 'DELIVERED' THEN now() END, now()
  FROM leads l
  JOIN (VALUES
    ('b0000000-0000-4000-8000-000000000004', 'DELIVERED'),
    ('b0000000-0000-4000-8000-000000000005', 'DELIVERED'),
    ('b0000000-0000-4000-8000-000000000006', 'DELIVERED'),
    ('b0000000-0000-4000-8000-000000000008', 'INITIAL'),
    ('b0000000-0000-4000-8000-000000000009', 'QC_VERIFIED'),
    ('b0000000-0000-4000-8000-000000000010', 'QC_REJECTED'),
    ('b0000000-0000-4000-8000-000000000011', 'DISPATCHED'),
    ('b0000000-0000-4000-8000-000000000012', 'CANCELLED'),
    ('b0000000-0000-4000-8000-000000000013', 'RTO')) AS o(lead_id, status) ON o.lead_id::uuid = l.id;

INSERT INTO accounts_records (id, order_id, status, updated_at)
SELECT ('d' || substr(o.id::text, 2))::uuid, o.id, 'INITIAL', now()
  FROM logistics_orders o WHERE o.status = 'DELIVERED';

INSERT INTO calls (id, lead_id, agent_id, phone, started_at, direction, outcome, duration, audio_url, updated_at)
SELECT ('e' || substr(l.id::text, 2))::uuid, l.id, u.id, l.primary_phone, now() - interval '1 hour',
       'OUTBOUND', 'ANSWERED', 60, 'https://pbx.r1-fixture.test/recordings/' || right(l.id::text, 2) || '.wav', now()
  FROM leads l JOIN users u ON u.email = 'harness.sales-agent@harness.test'
 WHERE l.id IN ('b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000003',
                'b0000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000005');

INSERT INTO activities (id, type, lead_id, description, due_at, updated_at)
SELECT ('f' || substr(l.id::text, 2))::uuid, 'TASK', l.id, 'R1 follow-up ' || l.name, now() + interval '1 day', now()
  FROM leads l
 WHERE l.id IN ('b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000003',
                'b0000000-0000-4000-8000-000000000004');

INSERT INTO audit_events (id, entity_type, entity_id, lead_id, action, actor_type, actor_id, source, after, updated_at)
SELECT e.id::uuid, e.entity_type, e.entity_id::uuid, e.lead_id::uuid, e.action, 'USER', u.id, 'r1-fixture',
       jsonb_build_object('fixture', e.action), now()
  FROM users u
 CROSS JOIN (VALUES
   ('a1000000-0000-4000-8000-000000000001', 'lead', 'b0000000-0000-4000-8000-000000000001',
    'b0000000-0000-4000-8000-000000000001', 'R1_OPEN_LEAD_EVENT'),
   ('a1000000-0000-4000-8000-000000000002', 'lead', 'b0000000-0000-4000-8000-000000000003',
    'b0000000-0000-4000-8000-000000000003', 'R1_RESTRICTED_LEAD_EVENT'),
   ('a1000000-0000-4000-8000-000000000003', 'logistics_order', 'c0000000-0000-4000-8000-000000000006',
    'b0000000-0000-4000-8000-000000000006', 'R1_RESTRICTED_ORDER_EVENT'),
   ('a1000000-0000-4000-8000-000000000004', 'lead', 'b0000000-0000-4000-8000-000000000004',
    'b0000000-0000-4000-8000-000000000004', 'R1_ARCHIVED_LEAD_EVENT'),
   ('a1000000-0000-4000-8000-000000000005', 'app_setting', 'a1000000-0000-4000-8000-0000000000ff',
    NULL, 'R1_NO_LEAD_EVENT')) AS e(id, entity_type, entity_id, lead_id, action)
 WHERE u.email = 'harness.superadmin@harness.test';

INSERT INTO saved_filters (id, user_id, name, conditions, updated_at)
SELECT 'a2000000-0000-4000-8000-000000000001', id, 'Agent own filter', '{"rules": []}'::jsonb, now()
  FROM users WHERE email = 'harness.sales-agent@harness.test';
