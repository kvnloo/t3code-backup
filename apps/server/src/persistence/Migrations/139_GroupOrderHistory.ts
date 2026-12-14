import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_group_origin_idx
    ON orchestration_v2_projection_runs(thread_id, julianday(requested_at), ordinal)
  `;

  // Keep group and creation fields alongside the delegation fields from 138
  // so the subscriber can skip older rows without reading their payloads.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.createdAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_active_group_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END IS NOT NULL
  `;

  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN before_rollback_completed_at TEXT`;

  // Most threads can seek the last eligible request by time. Mark exceptions
  // once so ordinary shell reads never scan a thread's pre-formation history.
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN request_out_of_order INTEGER`;
  yield* sql`
    UPDATE orchestration_v2_projection_runs SET request_out_of_order = 1
    WHERE run_id IN (
      SELECT run_id FROM (
        SELECT run_id, julianday(requested_at) AS at,
          LAG(julianday(requested_at)) OVER (PARTITION BY thread_id ORDER BY ordinal) AS previous
        FROM orchestration_v2_projection_runs
      ) WHERE at < previous
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_out_of_order_idx
    ON orchestration_v2_projection_runs(thread_id) WHERE request_out_of_order = 1
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_runs_check_order
    AFTER INSERT ON orchestration_v2_projection_runs
    WHEN EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = new.thread_id AND julianday(requested_at) > julianday(new.requested_at)
    ) OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = new.thread_id AND ordinal > new.ordinal
    )
    BEGIN
      UPDATE orchestration_v2_projection_runs SET request_out_of_order = 1 WHERE run_id = new.run_id;
    END
  `;
});
