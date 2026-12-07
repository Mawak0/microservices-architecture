using Olympiad.Intake.Application;
using Olympiad.Intake.Domain;
using Olympiad.Intake.Infrastructure.Persistence;
using Xunit;

namespace Olympiad.Intake.Tests;

public sealed class RetakeDeadlineTests
{
    [Fact]
    public async Task ExpirationBeforeCommitRejectsUnapprovedRetakeAndRollsBackDecision()
    {
        var db = new PostgresDatabase(TestDatabase.For("retake-deadline-" + Guid.NewGuid()));
        await db.InitializeAsync();
        var start = DateTimeOffset.Parse("2026-10-14T00:00:00Z");
        var deps = new Dependencies(start);
        await db.ExecuteAsync(async (tx, ct) =>
        {
            await tx.Receipts.AddAsync(Receipt.Restore("receipt", deps.Blank, 1, "/receipts/receipt/image", start), new byte[] {1}, "image/png", ct);
            return true;
        }, default);
        // Advance the clock only after the last game-profile read, before entering the following write transaction.
        var delayed = new DelayedStore(db, () => { if (deps.ProfileReads == 2) deps.Now = deps.Profile.SubmissionDeadline; });
        var admission = new RetakeAdmission(delayed, deps, deps, deps, deps);
        var handler = new RetakeUpload(delayed, admission, deps, deps, new());
        var failure = await Assert.ThrowsAsync<IntakeException>(() => handler.ExecuteAsync("receipt",
            new("check", "ticket", "qr", new byte[] {2}, "image/png", true), "observer", new("retake", "key", "body"), default));
        Assert.Equal(IntakeError.RetakeApprovalRequired, failure.Error);
        await db.ExecuteAsync(async (tx, ct) =>
        {
            Assert.Equal(1, await tx.Images.LatestAsync("receipt", ct));
            Assert.Null(await tx.Operations.FindAsync(new("retake", "key", "body"), ct));
            // Cancellation must still win, proving that the failed upload did not consume its unique decision.
            Assert.True(await tx.Images.DecideRetakeAsync("ticket", "receipt", 1, true, ct));
            return true;
        }, default);
    }

    private sealed class DelayedStore(IIntakeUnitOfWork inner, Action delay) : IIntakeUnitOfWork
    {
        public Task<T> ExecuteAsync<T>(Func<IIntakeTransaction, CancellationToken, Task<T>> action, CancellationToken ct)
        { delay(); return inner.ExecuteAsync(action, ct); }
    }
    private sealed class Dependencies(DateTimeOffset start) : IAdmissionGateway, IClock, IImageStorage, IBlankRegistry, IImageQrDecoder, IRetakeAuthorization
    {
        public DateTimeOffset Now = start;
        public Admission Profile = new("game", 1, "running", start.AddSeconds(1), false);
        public int ProfileReads;
        public BlankBinding Blank { get; } = new("blank","game","team","task","1");
        public ValueTask<DateTimeOffset> NowAsync(CancellationToken ct) => ValueTask.FromResult(Now);
        Task<Admission> IAdmissionGateway.GetAsync(string id, CancellationToken ct) { ProfileReads++; return Task.FromResult(Profile); }
        public Task<RetakeAuthorization> GetAsync(string check, string request, CancellationToken ct) =>
            Task.FromResult(new RetakeAuthorization("ticket","check","receipt","blank","game",1,false,false));
        public Task<BlankBinding> VerifyAsync(string qr, CancellationToken ct) => Task.FromResult(Blank);
        public string Decode(ReadOnlyMemory<byte> image, string mediaType) => "qr";
        public Task<string> SaveAsync(string receiptId, string blankId, ReadOnlyMemory<byte> bytes, string type, CancellationToken ct) =>
            Task.FromResult("image://receipt");
    }
}
