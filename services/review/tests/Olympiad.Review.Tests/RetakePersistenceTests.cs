using Npgsql;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class RetakePersistenceTests
{
    [Fact]
    public async Task LegacySnapshotsRetainReceiptIdentityAndCommittedAcknowledgment()
    {
        var database = Database();
        var tx = new NpgsqlTransactions(database);
        var check = DomainTests.Check();
        var original = check.Receipt;
        var game = OpenGame();
        check.RequestRetake("ticket", "admin", null, DomainTests.Now, game, true, 0, 1);
        await tx.Run<int>(null, s => { s.Checks.Save(check); return new(0); }, default);

        var identity = Identity("legacy-delivery");
        var delivery = new RetakeDelivery("ticket", check.Id, original.Id, original.BlankId,
            original.GameId, 2, original.AdmissionVersion);
        var committed = await new RetakeActions(tx, new Games(game), new Clock()).Apply(identity, delivery, default);
        using (var connection = database.Open())
        using (var command = new NpgsqlCommand("""
            UPDATE checks SET snapshot=(snapshot::jsonb-'appliedRetakes'-'acceptedReceipt')::text WHERE id=@id
            """, connection))
        {
            command.Parameters.AddWithValue("id", check.Id);
            Assert.Equal(1, command.ExecuteNonQuery());
        }

        // The old event's stable idempotency key already contains the durable response.
        // Do not infer that an arbitrary legacy ticket was accepted merely from its version.
        var restarted = new NpgsqlTransactions(database);
        var legacy = new RetakeActions(restarted, new Games(game), new OfflineClock());
        Assert.Equal(committed, await legacy.Apply(identity, delivery, default));
        var current = new RetakeActions(restarted, new Games(game), new Clock());
        Assert.Equal("RETAKE_NOT_AVAILABLE", (await Assert.ThrowsAsync<DomainFailure>(() =>
            current.Apply(Identity("unknown-delivery"), delivery with { RetakeId = "unknown" }, default))).Code);

        var duplicate = await new ReceiveReceipt(restarted, new Receipts(original), new OfflineTasks())
            .Execute(Identity("receipt-replay"), "receipt-replay", original, default);
        Assert.Equal(check.Id, duplicate.Value.Id);
        Assert.Equal(2, duplicate.Value.ImageVersion);
        Assert.EndsWith("/versions/2", duplicate.Value.ImageRef);

        var changed = original with { TaskId = "other-task" };
        Assert.Equal("RECEIPT_MISMATCH", (await Assert.ThrowsAsync<DomainFailure>(() =>
            new ReceiveReceipt(restarted, new Receipts(changed), new OfflineTasks())
                .Execute(Identity("tampered-receipt"), "tampered-receipt", changed, default))).Code);
    }

    [Fact]
    public async Task FinalizedGameCannotAuthorizeOrApproveAnOutstandingRetake()
    {
        var tx = new NpgsqlTransactions(Database());
        var check = DomainTests.Check();
        var game = OpenGame();
        check.RequestRetake("ticket", "admin", null, DomainTests.Now, game, true, 0, 1);
        await tx.Run<int>(null, s => { s.Checks.Save(check); return new(0); }, default);

        var actions = new RetakeActions(tx, new Games(game with { Status = "published" }), new Clock());
        Assert.Equal("REVIEW_FINALIZED", (await Assert.ThrowsAsync<DomainFailure>(() =>
            actions.Get(check.Id, "ticket", default))).Code);
        Assert.Equal("REVIEW_FINALIZED", (await Assert.ThrowsAsync<DomainFailure>(() =>
            actions.Approve(Identity("approval"), check.Id, "ticket", "approval", default))).Code);
        var current = (await tx.Run<CheckSnapshot>(null, s => new(s.Checks.Find(check.Id)!.Snapshot()), default)).Value;
        Assert.Null(current.Retake!.ApprovedBy);
        Assert.Equal(1, current.Receipt.ImageVersion);
    }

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
    private sealed class OfflineClock : IClock { public Task<DateTimeOffset> Now(CancellationToken ct) => throw new InvalidOperationException("Clock must not be called during replay"); }
    private sealed class Games(GameProfile game) : IGameProfiles { public Task<GameProfile> Get(string id, CancellationToken ct) => Task.FromResult(game); }
    private sealed class Receipts(Receipt receipt) : IAcceptedReceipts { public Task<Receipt> Get(string id, CancellationToken ct) => Task.FromResult(receipt); }
    private sealed class OfflineTasks : ITaskAnswers { public Task<string> Get(string id, CancellationToken ct) => throw new InvalidOperationException("Task lookup must not be called during receipt replay"); }
}
