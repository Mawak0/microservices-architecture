using Olympiad.Review.Application;
using Olympiad.Review.Domain;

namespace Olympiad.Review.Infrastructure;

public sealed class AssignmentExpiry(PostgresDatabase database) : IAssignmentExpiry
{
    public const int BatchSize = 50;
    public int BatchLimit => BatchSize;

    public int ReleaseBatch(DateTimeOffset now, CancellationToken ct) =>
        database.Store.Run((connection, transaction) =>
        {
            var scope = new DatabaseScope(connection, transaction, ct);
            var due = scope.ReadMany<CheckSnapshot>("""
                SELECT snapshot FROM checks WHERE assignment_until <= @now
                ORDER BY assignment_until, arrival_order LIMIT @limit FOR UPDATE SKIP LOCKED
                """, ("@now", now.UtcDateTime), ("@limit", BatchSize));
            var checks = new CheckRepository(scope);
            var released = 0;
            foreach (var snapshot in due)
            {
                var check = AnswerCheck.Restore(snapshot);
                if (!check.Expire(now)) continue;
                checks.Save(check);
                released++;
            }
            return released;
        }, ct);
}
