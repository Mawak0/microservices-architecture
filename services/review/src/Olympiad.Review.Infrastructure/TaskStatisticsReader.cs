using Npgsql;
using Olympiad.Review.Application;

namespace Olympiad.Review.Infrastructure;

public sealed class TaskStatisticsReader(PostgresDatabase database) : ITaskStatistics
{
    public async Task<IReadOnlyList<TaskStatistics>> Read(string gameId, string? taskId, CancellationToken ct)
    {
        await using var connection = await database.Store.OpenAsync(ct);
        await using var command = new NpgsqlCommand("""
            SELECT task_id, attempts, decided, correct FROM task_totals
            WHERE game_id=@game AND (@task='' OR task_id=@task) ORDER BY task_id
            """, connection);
        command.Parameters.AddWithValue("game", gameId);
        command.Parameters.AddWithValue("task", taskId ?? "");
        await using var rows = await command.ExecuteReaderAsync(ct);
        var result = new List<TaskStatistics>();
        while (await rows.ReadAsync(ct))
            result.Add(new(rows.GetString(0), rows.GetInt64(1), rows.GetInt64(2), rows.GetInt64(3)));
        if (result.Count == 0 && taskId != null) result.Add(new(taskId, 0, 0, 0));
        return result;
    }
}
