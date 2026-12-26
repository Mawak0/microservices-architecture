using Olympiad.Review.Application;
using Olympiad.Review.Domain;
namespace Olympiad.Review.Infrastructure;
internal sealed class CompletionRepository(DatabaseScope database) : ICompletionRepository
{
    public IReadOnlyList<string> TrackedGames()
    {
        // A single unfinished check or appeal is enough to defer background work.
        // Use the same partial indexes as Facts. Foreground status always returns full details.
        using var command = database.Command("""
            SELECT c.game_id FROM completions c
            WHERE c.snapshot::jsonb->>'published'='false' AND c.snapshot::jsonb->>'receiptIds' IS NOT NULL
              AND (SELECT 1 FROM checks WHERE game_id=c.game_id AND CASE WHEN snapshot::jsonb->>'verdict' IS NULL OR snapshot::jsonb->>'retake' IS NOT NULL THEN 1 ELSE 0 END = 1
                   ORDER BY arrival_order LIMIT 1) IS NULL
              AND (SELECT 1 FROM appeals WHERE game_id=c.game_id AND snapshot::jsonb->>'resolved'='false'
                   ORDER BY arrival_order LIMIT 1) IS NULL
            ORDER BY c.game_id
            """);
        using var reader = command.ExecuteReader(); var games = new List<string>();
        while (reader.Read()) games.Add(reader.GetString(0));
        return games;
    }
    public CompletionFacts Facts(string gameId, IReadOnlyList<string>? manifest)
    {
        using var command = database.Command("""
            SELECT (SELECT count(*) FROM checks WHERE game_id=@game AND @received),
                ARRAY(SELECT m.id FROM unnest(@ids) WITH ORDINALITY AS m(id, ord)
                      WHERE NOT EXISTS (SELECT 1 FROM checks WHERE game_id=@game AND receipt_id=m.id)
                      ORDER BY m.ord),
                ARRAY(SELECT id FROM checks WHERE game_id=@game AND CASE WHEN snapshot::jsonb->>'verdict' IS NULL OR snapshot::jsonb->>'retake' IS NOT NULL THEN 1 ELSE 0 END = 1
                      ORDER BY arrival_order),
                ARRAY(SELECT id FROM appeals WHERE game_id=@game AND snapshot::jsonb->>'resolved'='false'
                      ORDER BY arrival_order)
            """, ("@game", gameId), ("@received", manifest is not null), ("@ids", manifest?.ToArray() ?? Array.Empty<string>()));
        using var reader = command.ExecuteReader();
        reader.Read();
        return new(reader.GetInt64(0), reader.GetFieldValue<string[]>(1),
            reader.GetFieldValue<string[]>(2), reader.GetFieldValue<string[]>(3));
    }

    public GameReviewCompletion Get(string gameId)
    {
        var state = database.Read<CompletionSnapshot>("SELECT snapshot FROM completions WHERE game_id=@game", ("@game", gameId));
        return state is null ? new(gameId) : GameReviewCompletion.Restore(state);
    }
    public void Save(GameReviewCompletion completion)
    {
        var state = completion.Snapshot();
        var snapshot = DatabaseScope.Serialize(state);
        // Polling must remain read-only when the completion state has not changed.
        // Even an UPDATE of the same value creates a new row version and SSI conflicts.
        using var existing = database.Command("SELECT snapshot FROM completions WHERE game_id=@game", ("@game", state.GameId));
        if (existing.ExecuteScalar() is string persisted && persisted == snapshot) return;
        database.Execute("""
            INSERT INTO completions(game_id,snapshot) VALUES(@game,@snapshot)
            ON CONFLICT(game_id) DO UPDATE SET snapshot=excluded.snapshot
            """, ("@game", state.GameId), ("@snapshot", snapshot));
    }
}
