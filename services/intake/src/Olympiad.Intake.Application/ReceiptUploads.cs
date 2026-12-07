using Olympiad.Intake.Domain;

namespace Olympiad.Intake.Application;

public sealed record UploadReceipt(string Id, DateTimeOffset ReceivedAt, string Scope, string Fingerprint,
    SubmissionRejection? Rejection = null);
public sealed record QueuedReceipt(UploadReceipt? Upload, Receipt? Accepted = null);
public sealed record UploadWork(UploadReceipt Upload, OperationIdentity Operation, SubmitBlank Command, string WorkerToken);

public interface IReceiptUploadRepository
{
    Task<UploadReceipt?> FindAsync(string id, CancellationToken ct);
    Task<UploadReceipt?> FindForOperationAsync(OperationIdentity operation, CancellationToken ct);
    Task AddAsync(UploadReceipt upload, OperationIdentity operation, SubmitBlank command, CancellationToken ct);
    Task<UploadWork?> ClaimAsync(string workerToken, DateTimeOffset now, DateTimeOffset leaseUntil, CancellationToken ct);
    Task FinishAsync(UploadWork work, SubmissionRejection? rejection, CancellationToken ct);
    Task RetryAsync(UploadWork work, DateTimeOffset retryAt, CancellationToken ct);
}

public sealed class QueueReceiptUpload(IIntakeUnitOfWork store, ImageLimits limits, TimeProvider time)
{
    public Task<QueuedReceipt> ExecuteAsync(SubmitBlank command, OperationIdentity operation, CancellationToken ct) =>
        store.ExecuteAsync<QueuedReceipt>(async (tx, token) =>
        {
            var queued = await tx.Uploads.FindForOperationAsync(operation, token);
            if (queued is not null)
            {
                CheckFingerprint(queued.Fingerprint, operation);
                return new(queued);
            }

            var saved = await tx.Operations.FindAsync(operation, token);
            if (saved is not null)
            {
                var receipt = await tx.Receipts.FindAsync(saved.Match(operation).ReceiptId!, token);
                return new(null, receipt ?? throw new InvalidOperationException("Accepted receipt is missing."));
            }

            command.Validate(limits);
            var pending = await tx.Submissions.FindForOperationAsync(operation, token);
            if (pending is not null) CheckFingerprint(pending.Operation.Fingerprint, operation);
            var upload = new UploadReceipt(pending?.ReceiptId ?? Guid.NewGuid().ToString(), time.GetUtcNow(),
                operation.Scope, operation.Fingerprint);
            await tx.Uploads.AddAsync(upload, operation, command, token);
            return new(upload);
        }, ct);

    public Task<QueuedReceipt> GetAsync(string id, string scope, bool canReadAll, CancellationToken ct) =>
        store.ExecuteAsync<QueuedReceipt>(async (tx, token) =>
        {
            var accepted = await tx.Receipts.FindAsync(id, token);
            if (accepted is not null) return new(null, accepted);
            var queued = await tx.Uploads.FindAsync(id, token);
            if (queued is null || (!canReadAll && queued.Scope != scope))
                throw new IntakeException(IntakeError.NotFound, "Receipt was not found.");
            return new(queued);
        }, ct);

    private static void CheckFingerprint(string saved, OperationIdentity operation)
    {
        if (saved != operation.Fingerprint)
            throw new IntakeException(IntakeError.IdempotencyKeyReused, "The key belongs to a different request.");
    }
}

public sealed class ProcessReceiptUpload(IIntakeUnitOfWork store, AcceptBlank accept, TimeProvider time)
{
    private static readonly TimeSpan Lease = TimeSpan.FromSeconds(60);

    public async Task<bool> ExecuteAsync(CancellationToken ct)
    {
        var now = time.GetUtcNow();
        var work = await store.ExecuteAsync((tx, token) =>
            tx.Uploads.ClaimAsync(Guid.NewGuid().ToString(), now, now + Lease, token), ct);
        if (work is null) return false;

        using var attempt = CancellationTokenSource.CreateLinkedTokenSource(ct);
        attempt.CancelAfter(Lease - TimeSpan.FromSeconds(5));
        SubmissionRejection? rejection = null;
        try { await accept.ExecuteAsync(work.Command, work.Operation, attempt.Token, work.Upload.Id); }
        catch (IntakeException exception) when (IsRejected(exception.Error))
        { rejection = new(exception.Error, exception.Message); }
        catch when (!ct.IsCancellationRequested)
        {
            await store.ExecuteAsync(async (tx, token) =>
            {
                await tx.Uploads.RetryAsync(work, time.GetUtcNow().AddSeconds(1), token);
                return true;
            }, ct);
            throw;
        }
        await store.ExecuteAsync(async (tx, token) =>
        {
            await tx.Uploads.FinishAsync(work, rejection, token);
            return true;
        }, attempt.Token);
        return true;
    }

    private static bool IsRejected(IntakeError error) => error is IntakeError.InvalidImage or IntakeError.QrUnreadable
        or IntakeError.QrMismatch or IntakeError.InvalidQr or IntakeError.BlankAlreadyAccepted
        || SubmissionFinalizer.IsDefinitive(error);
}
