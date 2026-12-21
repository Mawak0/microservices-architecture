using Olympiad.Intake.Domain;

namespace Olympiad.Intake.Application;

public sealed record ManualSelection(string GameId, string TeamId, string TaskId, string BlankId);
public sealed record SubmitBlank(string QrToken, ReadOnlyMemory<byte> Image, string ImageMediaType, bool LegibilityConfirmed, string? GameId = null, ManualSelection? Manual = null)
{
    public void Validate(ImageLimits limits)
    {
        if (!LegibilityConfirmed)
            throw new IntakeException(IntakeError.LegibilityNotConfirmed, "The observer must confirm image legibility.");
        if ((Manual is null && string.IsNullOrWhiteSpace(QrToken)) || ImageMediaType is not ("image/png" or "image/jpeg"))
            throw new IntakeException(IntakeError.ValidationError, "A QR token and supported image media type are required.");
        if (Image.Length == 0 || Image.Length > limits.MaximumBytes)
            throw new IntakeException(IntakeError.InvalidImage, "Image exceeds the configured byte limit or is empty.");
    }
}
public sealed record AcceptedBlank(Receipt Receipt, bool Replayed);
public sealed record ImageLimits(int MaximumBytes = 15 * 1024 * 1024);

public sealed class AcceptBlank(IIntakeUnitOfWork store, IBlankRegistry registry,
    IAdmissionGateway games, ITeamAdmissionGateway teams, IImageQrDecoder decoder,
    SubmissionFinalizer finalizer, IClock clock, ImageLimits limits)
{

    public async Task<AcceptedBlank> ExecuteAsync(SubmitBlank command, OperationIdentity operation, CancellationToken ct)
    {
        try { return await ExecuteCoreAsync(command, operation, ct); }
        catch (IntakeException exception) when (!exception.IsRetryable && exception.Error != IntakeError.IdempotencyKeyReused)
        {
            // A replay may fail admission checks while the original request is still
            // uploading. Return no definitive rejection until the original settles.
            var accepted = await SettleUnreservedRejectionAsync(operation, exception, ct);
            if (accepted is not null) return new(accepted, true);
            throw;
        }
    }

    private async Task<AcceptedBlank> ExecuteCoreAsync(SubmitBlank command, OperationIdentity operation, CancellationToken ct)
    {
        var replay = await ReplayAsync(operation, ct);
        if (replay is not null) return new(replay, true);
        command.Validate(limits);
        var image = command.Image;
        BlankBinding blank;
        if (command.Manual is { } choice)
        {
            try
            {
                decoder.Decode(image, command.ImageMediaType);
                throw new IntakeException(IntakeError.QrMismatch, "Use normal intake for readable codes.");
            }
            catch (IntakeException ex) when (ex.Error == IntakeError.QrUnreadable && !ex.AmbiguousCode)
            {
                blank = await registry.ResolveAsync(choice.BlankId, ct);
            }
            if (blank.BlankId != choice.BlankId || blank.GameId != choice.GameId ||
                blank.TeamId != choice.TeamId || blank.TaskId != choice.TaskId)
                throw new IntakeException(IntakeError.QrMismatch, "Selection does not match the issued blank.");
        }
        else
        {
            var scanned = decoder.Decode(image, command.ImageMediaType);
            if (!string.Equals(scanned, command.QrToken, StringComparison.Ordinal))
                throw new IntakeException(IntakeError.QrMismatch, "The image QR does not match the submitted token.");
            blank = await registry.VerifyAsync(scanned, ct);
        }
        blank.RequireValid();
        PreviewBlank.RequireSameGame(command.GameId, blank);
        var admission = await games.GetAsync(blank.GameId, ct);
        (await teams.GetAsync(blank.TeamId, ct)).RequireEligible(blank);
        var now = await clock.NowAsync(ct);
        admission.RequireOpen(now);
        var pending = new PendingSubmission(Guid.NewGuid().ToString(), blank, image, command.ImageMediaType,
            operation, Guid.NewGuid().ToString(), now.AddSeconds(30));
        for (var attempt = 0; ; attempt++)
        {
            var result = await store.ExecuteSubmissionAsync(async (tx, token) =>
            {
                var prior = await tx.Operations.FindAsync(operation, token);
                if (prior is not null)
                    return new ReservationResult(await tx.Receipts.FindAsync(prior.Match(operation).ReceiptId!, token), false);
                var priorPending = await tx.Submissions.FindForOperationAsync(operation, token);
                if (priorPending is not null)
                {
                    if (priorPending.Operation.Fingerprint != operation.Fingerprint)
                        throw new IntakeException(IntakeError.IdempotencyKeyReused, "The key belongs to a different pending request.");
                    return new ReservationResult(null, true);
                }
                var session = await tx.Sessions.FindAsync(blank.GameId, token)
                    ?? throw new IntakeException(IntakeError.IntakeClosed, "Intake has not been opened.");
                session.RequireAccepting(admission, now);
                if (await tx.Receipts.ExistsForBlankAsync(blank.BlankId, token) || await tx.Submissions.ExistsForBlankAsync(blank.BlankId, token))
                    throw new IntakeException(IntakeError.BlankAlreadyAccepted, "The blank is already accepted or reserved by an upload.");
                await tx.Submissions.AddAsync(pending, token);
                return new ReservationResult(null, false);
            }, ct);
            if (result.Receipt is not null) return new(result.Receipt, true);
            if (result.WaitForOwner)
            {
                if (attempt >= 400) throw new IntakeException(IntakeError.IntakeBusy, "The original upload is still pending; retry with the same key.");
                await Task.Delay(50, ct); continue;
            }
            break;
        }
        try { return new(await finalizer.ExecuteAsync(pending, ct), false); }
        catch (IntakeException exception) when (!exception.IsRetryable || exception.Error == IntakeError.StorageUnavailable)
        {
            // A late worker cannot compensate an upload whose receipt was already accepted or reassigned.
            var rejected=await finalizer.AbandonAsync(pending, exception, CancellationToken.None);
            if(rejected.Accepted is not null) return new(rejected.Accepted,true);
            if(rejected.Compensate) throw new IntakeException(exception.Error,exception.Message) {CompensationResourceId=pending.ReceiptId};
            throw new IntakeException(IntakeError.IntakeBusy,"Another worker owns this submission; retry with the same key.");
        }
    }

    private Task<Receipt?> SettleUnreservedRejectionAsync(OperationIdentity operation, IntakeException exception, CancellationToken ct) =>
        store.ExecuteAsync<Receipt?>(async (tx, token) =>
        {
            var prior = await tx.Operations.FindAsync(operation, token);
            if (prior is not null)
                return await tx.Receipts.FindAsync(prior.Match(operation).ReceiptId!, token)
                    ?? throw new InvalidOperationException("The saved acceptance has no receipt.");
            var pending = await tx.Submissions.FindForOperationAsync(operation, token);
            if (pending is not null)
            {
                if (pending.Operation.Fingerprint != operation.Fingerprint)
                    throw new IntakeException(IntakeError.IdempotencyKeyReused, "The key belongs to a different pending request.");
                throw new IntakeException(IntakeError.IntakeBusy, "The original upload is still pending; retry with the same key.");
            }
            await tx.Operations.SaveAsync(operation, new()
                { Rejection = new(exception.Error, exception.Message, exception.CompensationResourceId) }, token);
            return null;
        }, ct);

    private Task<Receipt?> ReplayAsync(OperationIdentity operation, CancellationToken ct) => store.ExecuteAsync(async (tx, token) =>
    {
        var prior = await tx.Operations.FindAsync(operation, token);
        return prior is null ? null : await tx.Receipts.FindAsync(prior.Match(operation).ReceiptId!, token);
    }, ct);
    private sealed record ReservationResult(Receipt? Receipt, bool WaitForOwner);
}
