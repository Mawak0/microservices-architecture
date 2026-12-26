using Olympiad.Review.Application;
using Olympiad.Review.Domain;

namespace Olympiad.Review.Infrastructure;

public sealed class RetakeWorklist(PostgresDatabase database) : IRetakeWorklist
{
    public Task<IReadOnlyList<RetakeTicket>> List(string gameId, int offset, int limit, CancellationToken ct) =>
        database.Store.RunAsync<IReadOnlyList<RetakeTicket>>(async (connection, transaction, token) =>
            (await new DatabaseScope(connection, transaction, token).ReadManyAsync<CheckSnapshot>("""
                SELECT snapshot FROM checks WHERE game_id=@game AND queue_stage=@stage
                ORDER BY arrival_order OFFSET @offset LIMIT @limit
                """, ("@game", gameId), ("@stage", (int)CheckStage.AwaitingRetake), ("@offset", offset), ("@limit", limit)))
                .Select(snapshot => RetakeTicket.From(AnswerCheck.Restore(snapshot))!).ToArray(), ct);
}
