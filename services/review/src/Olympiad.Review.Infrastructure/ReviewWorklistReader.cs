using Olympiad.Review.Application;
using Olympiad.Review.Domain;

namespace Olympiad.Review.Infrastructure;

public sealed class ReviewWorklistReader(PostgresDatabase database) : IReviewWorklistReader
{
    public Task<QueueCounts> Counts(ReviewSearch search, DateTimeOffset now, CancellationToken ct) =>
        Read(async db =>
        {
            using var command = db.Command("""
                SELECT count(*) FILTER (WHERE queue_stage=0 OR (queue_stage=1 AND assignment_until<=@now)),
                       count(*) FILTER (WHERE queue_stage=3 OR (queue_stage=4 AND assignment_until<=@now))
                FROM checks WHERE game_id=@game AND queue_stage IN (0,1,3,4)
                """, ("@game", search.GameId), ("@now", now.UtcDateTime));
            await using var reader = await command.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            return new QueueCounts(checked((int)reader.GetInt64(0)), checked((int)reader.GetInt64(1)));
        }, ct);

    public Task<IReadOnlyList<CheckSummary>> Search(ReviewSearch search, DateTimeOffset now, CancellationToken ct) =>
        Read<IReadOnlyList<CheckSummary>>(async db =>
        {
            // Only fixed column names become SQL. Filter values are always parameters.
            var filters = new List<string> { "game_id=@game" };
            var args = new List<(string, object?)> { ("@game", search.GameId), ("@offset", search.Offset),
                ("@limit", search.Limit + 1) };
            void Filter(string column, string? value)
            {
                if (value is null) return;
                filters.Add($"{column}=@{column}");
                args.Add(("@" + column, value));
            }
            Filter("subject_team", search.TeamId);
            Filter("subject_task", search.TaskId);
            Filter("receipt_id", search.ReceiptId);
            Filter("subject_blank", search.BlankId);
            Filter("id", search.Id);
            var rows = await db.ReadManyAsync<CheckSnapshot>($"""
                SELECT snapshot FROM checks WHERE {string.Join(" AND ", filters)}
                ORDER BY arrival_order DESC OFFSET @offset LIMIT @limit
                """, args.ToArray());
            return rows.Select(c => Summary(c, now)).ToArray();
        }, ct);

    public Task<ReviewerActivity> Activity(ReviewSearch search, string actorId, DateTimeOffset now, CancellationToken ct) =>
        Read(async db =>
        {
            var assignments = await db.ReadManyAsync<CheckSnapshot>("""
                SELECT snapshot FROM checks WHERE game_id=@game AND assigned_actor=@actor AND assignment_until>@now
                ORDER BY arrival_order
                """, ("@game", search.GameId), ("@actor", actorId), ("@now", now.UtcDateTime));
            var decisions = await db.ReadManyAsync<CheckSnapshot>("""
                SELECT snapshot FROM checks WHERE game_id=@game AND last_verdict_actor=@actor
                ORDER BY last_verdict_at DESC,arrival_order DESC OFFSET @offset LIMIT @limit
                """, ("@game", search.GameId), ("@actor", actorId), ("@offset", search.Offset), ("@limit", search.Limit + 1));
            var checks = assignments.Select(AnswerCheck.Restore).ToArray();
            var active = checks.Where(c => c.Stage == CheckStage.AppealChecking).ToArray();
            var activeAppeals = Array.Empty<AppealView>();
            if (active.Length > 0)
            {
                var rows = await db.ReadManyAsync<AppealSnapshot>(
                    "SELECT snapshot FROM appeals WHERE check_id=ANY(@ids)",
                    ("@ids", active.Select(c => c.Id).ToArray()));
                var appeals = rows.Select(Appeal.Restore).ToDictionary(a => a.CheckId);
                activeAppeals = active.Select(c => AppealView.From(appeals[c.Id], c)).ToArray();
            }
            return new ReviewerActivity(checks.Select(c => CheckView.From(c)).ToArray(),
                decisions.Take(search.Limit).Select(c => Summary(c, now)).ToArray(),
                decisions.Count > search.Limit ? search.Offset + search.Limit : null, activeAppeals);
        }, ct);

    private Task<T> Read<T>(Func<DatabaseScope, Task<T>> query, CancellationToken ct) =>
        database.Store.RunAsync((connection, transaction, token) => query(new(connection, transaction, token)), ct);

    private static CheckSummary Summary(CheckSnapshot snapshot, DateTimeOffset now)
    {
        var view = CheckView.AsOf(snapshot, now);
        return new(view.Id, view.ReceiptId, view.GameId, view.TeamId, view.TaskId, view.TaskNumber,
            view.Status, view.Verdict, view.Revision, view.ImageVersion);
    }
}
