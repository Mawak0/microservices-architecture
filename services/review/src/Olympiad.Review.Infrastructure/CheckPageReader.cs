using System.Globalization;
using System.Text.Json;
using Npgsql;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;

namespace Olympiad.Review.Infrastructure;

public sealed class CheckPageReader(PostgresDatabase database) : ICheckPageReader
{
    public async Task<CheckPage> Read(string gameId, long cursor, int limit, DateTimeOffset now, CancellationToken ct)
    {
        if (cursor < 0 || limit is < 1 or > CheckPage.MaxLimit)
            throw new DomainFailure("VALIDATION_ERROR", FailureKind.Validation);

        await using var connection = await database.Store.OpenAsync(ct);
        await using var command = new NpgsqlCommand("""
            SELECT arrival_order, snapshot FROM checks
            WHERE game_id = @game AND arrival_order > @cursor
            ORDER BY arrival_order LIMIT @take
            """, connection);
        command.Parameters.AddWithValue("game", gameId);
        command.Parameters.AddWithValue("cursor", cursor);
        command.Parameters.AddWithValue("take", limit + 1);
        await using var rows = await command.ExecuteReaderAsync(ct);
        var items = new List<CheckView>(limit);
        while (await rows.ReadAsync(ct))
        {
            if (items.Count == limit)
                return new(items, cursor.ToString(CultureInfo.InvariantCulture));
            cursor = rows.GetInt64(0);
            var snapshot = JsonSerializer.Deserialize<CheckSnapshot>(rows.GetString(1), DatabaseScope.Json)!;
            items.Add(CheckView.AsOf(snapshot, now));
        }
        return new(items, null);
    }
}
