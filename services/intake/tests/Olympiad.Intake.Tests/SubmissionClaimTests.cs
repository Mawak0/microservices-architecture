using Npgsql;
using Olympiad.Intake.Application;
using Olympiad.Intake.Infrastructure.Persistence;
using Xunit;

namespace Olympiad.Intake.Tests;

public sealed class SubmissionClaimTests
{
    [Fact]
    public async Task RecoverySkipsLockedReservationAndDoesNotStealAnActiveLease()
    {
        var cs = TestDatabase.For(Guid.NewGuid().ToString());
        var db = new PostgresDatabase(cs);
        await db.InitializeAsync();
        var now = DateTimeOffset.UtcNow;
        await db.ExecuteAsync(async (s, ct) =>
        {
            foreach (var id in new[] { "first", "second" })
                await s.Submissions.AddAsync(new PendingSubmission(id, new(id,"game","team","task","1"),
                    new byte[] { 1 }, "image/png", new("accept",id,"hash"), "old", now.AddSeconds(-5)), ct);
            return true;
        }, default);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        Task<PendingSubmission?> Claim(string worker) => db.ExecuteAsync((s, ct) =>
            s.Submissions.ClaimExpiredAsync(worker, now, now.AddMinutes(1), ct), timeout.Token);
        await using var other = new NpgsqlConnection(cs);
        await other.OpenAsync(timeout.Token);
        await using var tx = await other.BeginTransactionAsync(timeout.Token);
        await using var command = new NpgsqlCommand(
            "SELECT receipt_id FROM submissions WHERE receipt_id='first' FOR UPDATE", other, tx);
        await command.ExecuteScalarAsync(timeout.Token);
        Assert.Equal("second", (await Claim("a"))?.ReceiptId);
        Assert.Null(await Claim("b"));
        await tx.RollbackAsync(timeout.Token);
        Assert.Equal("first", (await Claim("b"))?.ReceiptId);
        Assert.Null(await Claim("c"));
    }
}
