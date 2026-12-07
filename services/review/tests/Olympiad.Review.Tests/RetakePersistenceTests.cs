using Npgsql;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class RetakePersistenceTests
{
    [Fact]
    public async Task OutstandingTicketRequiresApprovalWhenDeadlinePasses()
    {
        var tx = new NpgsqlTransactions(Database());
        var check = DomainTests.Check();
        var game = OpenGame();
        check.RequestRetake("ticket", "admin", null, DomainTests.Now, game, true, 0, 1);
        await tx.Run<int>(null, s => { s.Checks.Save(check); return new(0); }, default);
        var before = new RetakeActions(tx, new Games(game), new Clock());
        Assert.False((await before.Get(check.Id, "ticket", default)).RequiresApproval);
        var after = new RetakeActions(tx, new Games(game with { SubmissionDeadline = DomainTests.Now }), new Clock());
        Assert.True((await after.Get(check.Id, "ticket", default)).RequiresApproval);
        Assert.True((await after.Approve(Identity("approval"), check.Id, "ticket", "ok", default)).Value.Approved);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CancellationChangesReviewOnlyAfterIntakeFencesTheTicket(bool accepted)
    {
        var tx = new NpgsqlTransactions(Database());
        var check = DomainTests.Check();
        check.RequestRetake("ticket", "admin", null, DomainTests.Now, OpenGame(), true, 0, 1);
        await tx.Run<int>(null, s => { s.Checks.Save(check); return new(0); }, default);
        var cancel = new CancelRetake(tx, new Cancellation(accepted), new Clock());
        var identity = Identity("cancel");
        if (accepted)
        {
            var result = await cancel.Execute(identity, check.Id, "ticket", "reason", default);
            Assert.Equal("pending", result.Value.Status);
            Assert.Null(result.Value.Lease);
            var replay = await cancel.Execute(identity, check.Id, "ticket", "reason", default);
            Assert.Equal(System.Text.Json.JsonSerializer.Serialize(result), System.Text.Json.JsonSerializer.Serialize(replay));
        }
        else Assert.Equal("RETAKE_ALREADY_STORED", (await Assert.ThrowsAsync<DomainFailure>(() =>
            cancel.Execute(identity, check.Id, "ticket", "reason", default))).Code);
        var current = (await tx.Run<CheckSnapshot>(null, s => new(s.Check(check.Id).Snapshot()), default)).Value;
        Assert.Equal(accepted, current.Retake is null);
    }
    [Fact]
    public async Task AdminCorrectionRequiresCurrentRevisionAndPhotoVersion()
    {
        var tx = new NpgsqlTransactions(Database());
        var check = DomainTests.Check();
        check.Claim("checker", "first", DomainTests.Now, TimeSpan.FromMinutes(1), false);
        check.Record(Verdict.Incorrect, "checker", "first", DomainTests.Now);
        check.RequestRetake("ticket", "admin", null, DomainTests.Now, OpenGame(), true, check.Revision, 1);
        check.ApproveRetake("ticket", "admin", "ok");
        check.ApplyRetake("ticket", check.Receipt.Id, check.Receipt.BlankId, check.Receipt.GameId, 2);
        check.Claim("checker", "second", DomainTests.Now, TimeSpan.FromMinutes(1), false);
        check.Record(Verdict.Incorrect, "checker", "second", DomainTests.Now);
        await tx.Run<int>(null, s => { s.Checks.Save(check); return new(0); }, default);
        var correct = new CorrectVerdict(tx, new Clock());
        Assert.Equal("IMAGE_VERSION_CONFLICT", (await Assert.ThrowsAsync<DomainFailure>(() =>
            correct.Execute(Identity("old-image"), check.Id, Verdict.Correct, "reason", default, check.Revision, 1))).Code);
        Assert.Equal("REVISION_CONFLICT", (await Assert.ThrowsAsync<DomainFailure>(() =>
            correct.Execute(Identity("old-revision"), check.Id, Verdict.Correct, "reason", default, check.Revision-1, 2))).Code);
        Assert.Equal("correct", (await correct.Execute(Identity("valid"), check.Id, Verdict.Correct,
            "reason", default, check.Revision, 2)).Value.Verdict);
    }

    private sealed class Cancellation(bool accepted) : IRetakeCancellationGateway
    {
        public Task<RetakeCancellationAck> Cancel(RetakeCancellationRequest request, CancellationToken ct) =>
            Task.FromResult(new RetakeCancellationAck(request.RetakeId, request.ReceiptId, request.ImageVersion, accepted));
    }

    private static PostgresDatabase Database()
    {
        var database = new PostgresDatabase(TestDatabase.For("retake-" + Guid.NewGuid()));
        database.Initialize();
        return database;
    }

    private static CommandIdentity Identity(string key) => new("integration", "retake", key, "fingerprint");
    private static GameProfile OpenGame() => DomainTests.Game() with { Status = "running", SubmissionDeadline = DomainTests.Now.AddHours(1) };
    private sealed class Clock : IClock { public Task<DateTimeOffset> Now(CancellationToken ct) => Task.FromResult(DomainTests.Now); }
    private sealed class Games(GameProfile game) : IGameProfiles { public Task<GameProfile> Get(string id, CancellationToken ct) => Task.FromResult(game); }
}
