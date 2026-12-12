WITH cancelled AS (
  UPDATE "Task" AS task
  SET status = 'CANCELLED', "finishedAt" = CURRENT_TIMESTAMP,
      "activeKey" = NULL, "updatedAt" = CURRENT_TIMESTAMP
  WHERE task.status = 'CANCELLING'
    AND task."errorCode" = 'PROVIDER_OUTCOME_UNKNOWN'
    AND NOT EXISTS (
      SELECT 1 FROM "CollectionOperation" AS operation
      WHERE operation."taskId" = task.id
        AND operation.status IN ('READY', 'SENDING', 'PENDING')
    )
  RETURNING task.id, task."attemptNo"
), finished_attempts AS (
  UPDATE "TaskAttempt" AS attempt
  SET status = 'CANCELLED', "finishedAt" = CURRENT_TIMESTAMP
  FROM cancelled WHERE attempt."taskId" = cancelled.id AND attempt.number = cancelled."attemptNo"
), removed_dispatch AS (
  DELETE FROM "TaskDispatch" AS dispatch
  USING cancelled WHERE dispatch."taskId" = cancelled.id
)
INSERT INTO "TaskEvent" (id, "taskId", status, action)
SELECT gen_random_uuid(), id, 'CANCELLED', 'task.cancelled' FROM cancelled;
