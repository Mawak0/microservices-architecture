using Olympiad.Review.Application;
using Olympiad.Review.Domain;
namespace Olympiad.Review.Infrastructure;
internal sealed class CheckRepository(DatabaseScope database) : ICheckRepository
{
    public AnswerCheck? Find(string id) => Restore(database.Read<CheckSnapshot>(
        "SELECT snapshot FROM checks WHERE id=@id", ("@id", id)));
    public AnswerCheck? FindByReceipt(string receiptId) => Restore(database.Read<CheckSnapshot>(
        "SELECT snapshot FROM checks WHERE receipt_id=@id", ("@id", receiptId)));
    public IReadOnlyList<AnswerCheck> ForGame(string gameId) => database.ReadMany<CheckSnapshot>(
        "SELECT snapshot FROM checks WHERE game_id=@game ORDER BY arrival_order", ("@game", gameId))
        .Select(AnswerCheck.Restore).ToArray();
    public void Save(AnswerCheck check) => database.Execute("""
        INSERT INTO checks(id,receipt_id,game_id,snapshot,assignment_until)
        VALUES(@id,@receipt,@game,@snapshot,CAST(@until AS timestamptz))
        ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot, assignment_until=excluded.assignment_until
        """, ("@id", check.Id), ("@receipt", check.Receipt.Id), ("@game", check.Receipt.GameId),
        ("@snapshot", DatabaseScope.Serialize(check.Snapshot())), ("@until", check.Assignment?.ExpiresAt.UtcDateTime));
    private static AnswerCheck? Restore(CheckSnapshot? snapshot) => snapshot is null ? null : AnswerCheck.Restore(snapshot);
}
