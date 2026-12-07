using Amazon.S3;
using Olympiad.Intake.Infrastructure.Http;
using Olympiad.Intake.Infrastructure.Images;
using Olympiad.Persistence.Postgres;
using Olympiad.Storage.S3;
using Olympiad.Workflows.Infrastructure;
using Olympiad.Intake.Application;
using Olympiad.Intake.Domain;
using Olympiad.Intake.Infrastructure.Persistence;
using Xunit;

namespace Olympiad.Intake.Tests;

public sealed class SubmissionRejectionTests
{
    private static readonly SubmitBlank Command = new("qr", new byte[] { 1, 2, 3 }, "image/png", true);
    private static readonly OperationIdentity Identity = new("accept", "upload", "body");

    [Theory]
    [InlineData(IntakeError.NotFound)]
    [InlineData(IntakeError.TeamNotAdmitted)]
    [InlineData(IntakeError.AdmissionVersionMismatch)]
    public async Task ADefinitivelyRejectedSubmissionCannotLaterBeAcceptedByRecovery(IntakeError error)
    {
        var (db, deps, finalizer, accept) = await PrepareAsync();
        // Initial admission succeeds; after image persistence, the dependency refuses.
        deps.AfterSave = () =>
        {
            deps.TeamFailure = error;
            return Task.CompletedTask;
        };
        var rejected = await Assert.ThrowsAsync<IntakeException>(() => accept.ExecuteAsync(Command, Identity, default));
        Assert.Equal(error, rejected.Error);
        Assert.NotNull(rejected.CompensationResourceId);
        Assert.Empty((await new GetIntakeSession(db).ExecuteAsync("game", default)).ReceiptIds);

        deps.TeamFailure = null;
        deps.AfterSave = null;
        deps.Now = deps.Now.AddSeconds(31);
        Assert.False(await new RecoverPendingSubmission(db, finalizer, deps).ExecuteAsync(default));
        Assert.Empty((await new GetIntakeSession(db).ExecuteAsync("game", default)).ReceiptIds);
        var retry = await Assert.ThrowsAsync<IntakeException>(() => accept.ExecuteAsync(Command, Identity, default));
        Assert.Equal(rejected.Error, retry.Error);
        Assert.Equal(rejected.Message, retry.Message);
        Assert.Equal(rejected.CompensationResourceId, retry.CompensationResourceId);
        Assert.Equal(IntakeError.IdempotencyKeyReused, (await Assert.ThrowsAsync<IntakeException>(() =>
            accept.ExecuteAsync(Command, Identity with { Fingerprint = "different" }, default))).Error);
        // The blank itself is not consumed; a new submission can succeed.
        Assert.False((await accept.ExecuteAsync(Command, Identity with { Key = "new-submission" }, default)).Replayed);
    }

    [Fact]
    public async Task RestartedOutboxRemovesTheS3ImageWhenAdmissionClosesAfterTheWrite()
    {
        var connectionString = TestDatabase.For("closed-after-image-" + Guid.NewGuid());
        var (db, deps, _, accept) = await PrepareAsync(connectionString);
        var options = new S3Options(Environment.GetEnvironmentVariable("TEST_S3_ENDPOINT")!, "us-east-1",
            Environment.GetEnvironmentVariable("TEST_S3_ACCESS_KEY")!, Environment.GetEnvironmentVariable("TEST_S3_SECRET_KEY")!, "answer-images");
        using var s3 = options.CreateClient();
        var objects = new S3Objects(s3, options.Bucket);
        await objects.InitializeAsync(default);
        deps.Images = new S3ImageStorage(objects);
        deps.AfterSave = () =>
        {
            deps.Game = deps.Game with { Version = 2, Status = "submission-closed", SubmissionDeadline = deps.Now };
            return Task.CompletedTask;
        };

        var rejected = await Assert.ThrowsAsync<IntakeException>(() => accept.ExecuteAsync(Command, Identity, default));
        Assert.Equal(IntakeError.IntakeClosed, rejected.Error);
        var resource = Assert.IsType<string>(rejected.CompensationResourceId);
        var key = S3Objects.Key(resource, S3Objects.Digest(Command.Image.Span));
        Assert.NotNull(await s3.GetObjectMetadataAsync(options.Bucket, key));
        Assert.Empty((await new GetIntakeSession(db).ExecuteAsync("game", default)).ReceiptIds);
        Assert.Null(await db.ExecuteAsync((tx, ct) => tx.Submissions.FindForOperationAsync(Identity, ct), default));

        // Recreate the service's storage, process store, delivery adapter and worker from the same database.
        var reopened = new PostgresDatabase(connectionString);
        await reopened.InitializeAsync();
        using var restartedS3 = options.CreateClient();
        using var review = new HttpClient(new UnexpectedReviewCall()) { BaseAddress = new Uri("https://review.example/") };
        var transport = new ReviewDelivery(review, new PostgresProcesses(new PostgresStore(connectionString)),
            new S3Objects(restartedS3, options.Bucket));
        var worker = new DeliverPendingEvent(reopened, transport, deps);
        Assert.True(await worker.ExecuteAsync(default));
        var missing = await Assert.ThrowsAsync<AmazonS3Exception>(() => restartedS3.GetObjectMetadataAsync(options.Bucket, key));
        Assert.Equal(System.Net.HttpStatusCode.NotFound, missing.StatusCode);
        Assert.False(await worker.ExecuteAsync(default));
        Assert.Equal(IntakeError.IntakeClosed, (await Assert.ThrowsAsync<IntakeException>(() =>
            accept.ExecuteAsync(Command, Identity, default))).Error);
    }

    private sealed class UnexpectedReviewCall : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
            throw new InvalidOperationException("An abandoned submission must not reach Review.");
    }

    [Fact]
    public async Task RecoveryPersistsTheRejectionEvenWhenTheOriginalRequestNeverReceivedItsResponse()
    {
        var (db, deps, finalizer, accept) = await PrepareAsync();
        var pending = new PendingSubmission("interrupted", new("blank", "game", "team", "task", "1"),
            Command.Image, Command.ImageMediaType, Identity, "crashed", deps.Now.AddSeconds(-1));
        await db.ExecuteAsync(async (tx, ct) => { await tx.Submissions.AddAsync(pending, ct); return true; }, default);
        deps.TeamFailure = IntakeError.NotFound;
        Assert.True(await new RecoverPendingSubmission(db, finalizer, deps).ExecuteAsync(default));
        deps.TeamFailure = null;

        var rejected = await Assert.ThrowsAsync<IntakeException>(() => accept.ExecuteAsync(Command, Identity, default));
        Assert.Equal(IntakeError.NotFound, rejected.Error);
        Assert.Equal(pending.ReceiptId, rejected.CompensationResourceId);
        Assert.Empty((await new GetIntakeSession(db).ExecuteAsync("game", default)).ReceiptIds);
        Assert.Null(await db.ExecuteAsync((tx, ct) => tx.Submissions.FindForOperationAsync(Identity, ct), default));
        var cleanup = await db.ExecuteAsync((tx, ct) => tx.Outbox.ClaimAsync("cleanup", deps.Now, deps.Now.AddSeconds(30), ct), default);
        Assert.Equal(pending.ReceiptId, Assert.IsType<UploadAbandoned>(cleanup!.Event).AggregateId);
    }

    [Fact]
    public async Task DuplicateDependencyRefusalMustNotOverrideAnUploadStillInProgress()
    {
        var (db, deps, _, accept) = await PrepareAsync();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        deps.AfterSave = async () => { entered.TrySetResult(); await release.Task; };
        var original = accept.ExecuteAsync(Command, Identity, default);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
        try
        {
            deps.TeamFailure = IntakeError.NotFound;
            var retry = await Assert.ThrowsAsync<IntakeException>(() => accept.ExecuteAsync(Command, Identity, default));
            Assert.Equal(IntakeError.IntakeBusy, retry.Error);
        }
        finally
        {
            deps.TeamFailure = null;
            release.TrySetResult();
        }
        var accepted = await original.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Single((await new GetIntakeSession(db).ExecuteAsync("game", default)).ReceiptIds);
        Assert.Equal(accepted.Receipt.Id, (await accept.ExecuteAsync(Command, Identity, default)).Receipt.Id);
    }

    private static async Task<(PostgresDatabase Db, Dependencies Deps, SubmissionFinalizer Finalizer, AcceptBlank Accept)> PrepareAsync(string? connectionString = null)
    {
        var db = new PostgresDatabase(connectionString ?? TestDatabase.For("submission-rejection-" + Guid.NewGuid()));
        await db.InitializeAsync();
        var deps = new Dependencies();
        await new SynchronizeIntake(db, deps, deps).ExecuteAsync("game", 1, new("open", "key", "body"), default);
        var finalizer = new SubmissionFinalizer(db, deps, deps, deps, deps);
        return (db, deps, finalizer, new AcceptBlank(db, deps, deps, deps, deps, finalizer, deps, new()));
    }

    private sealed class Dependencies : IClock, IAdmissionGateway, ITeamAdmissionGateway, IBlankRegistry, IImageStorage, IImageQrDecoder
    {
        public DateTimeOffset Now = new(2026, 10, 14, 0, 0, 0, TimeSpan.Zero);
        public Admission Game { get; set; } = new("game", 1, "running", new(2026, 10, 14, 1, 0, 0, TimeSpan.Zero), false);
        public IImageStorage? Images { get; set; }
        public IntakeError? TeamFailure;
        public Func<Task>? AfterSave;

        public ValueTask<DateTimeOffset> NowAsync(CancellationToken ct) => ValueTask.FromResult(Now);
        Task<Admission> IAdmissionGateway.GetAsync(string id, CancellationToken ct) =>
            Task.FromResult(Game);
        Task<TeamAdmission> ITeamAdmissionGateway.GetAsync(string id, CancellationToken ct) => TeamFailure is { } failure
            ? throw new IntakeException(failure, "Team admission refused.")
            : Task.FromResult(new TeamAdmission("team", "game", true));
        public Task<BlankBinding> VerifyAsync(string qr, CancellationToken ct) =>
            Task.FromResult(new BlankBinding("blank", "game", "team", "task", "1"));
        public string Decode(ReadOnlyMemory<byte> image, string type) => "qr";
        public async Task<string> SaveAsync(string receiptId, string blankId, ReadOnlyMemory<byte> bytes, string type, CancellationToken ct)
        {
            var imageRef = Images is null ? "image://" + receiptId : await Images.SaveAsync(receiptId, blankId, bytes, type, ct);
            if (AfterSave is not null) await AfterSave();
            return imageRef;
        }
    }
}
