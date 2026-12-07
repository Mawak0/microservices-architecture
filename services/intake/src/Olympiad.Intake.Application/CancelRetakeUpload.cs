using Olympiad.Intake.Domain;

namespace Olympiad.Intake.Application;

public sealed record RetakeCancellation(string RetakeId, string ReceiptId, string GameId, string BlankId, int ImageVersion);
public sealed record RetakeCancellationResult(string RetakeId, string ReceiptId, int ImageVersion, bool Cancelled);

public sealed class CancelRetakeUpload(IIntakeUnitOfWork store)
{
    public Task<RetakeCancellationResult> ExecuteAsync(RetakeCancellation request, CancellationToken ct) =>
        store.ExecuteAsync(async (s, token) =>
        {
            var receipt = await s.Receipts.FindAsync(request.ReceiptId, token);
            if (receipt is null || receipt.Blank.GameId != request.GameId || receipt.Blank.BlankId != request.BlankId)
                throw new IntakeException(IntakeError.RetakeConflict, "Retake does not match this receipt.");
            var cancelled = await s.Images.DecideRetakeAsync(request.RetakeId, receipt.Id, request.ImageVersion, true, token);
            return new RetakeCancellationResult(request.RetakeId, receipt.Id, request.ImageVersion, cancelled);
        }, ct);
}
