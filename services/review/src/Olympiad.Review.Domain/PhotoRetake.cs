namespace Olympiad.Review.Domain;

public sealed record PhotoRetake(string Id, string RequestedBy, DateTimeOffset RequestedAt,
    bool RequiresApproval, bool ResumeAppeal, string? ApprovedBy = null, string? ApprovalReason = null);
public sealed record AppliedPhotoRetake(string Id, int ImageVersion);
public sealed record CancelledPhotoRetake(PhotoRetake Request, string ActorId, string Reason, DateTimeOffset CancelledAt, int ImageVersion);

public sealed partial class AnswerCheck
{
    public void RequestRetake(string id, string actor, string? token, DateTimeOffset now, GameProfile game,
        bool admin, int expectedRevision, int? expectedImageVersion)
    {
        RequireRevision(expectedRevision);
        RequireImageVersion(expectedImageVersion);
        if (Retake is not null) throw new DomainFailure("RETAKE_ALREADY_REQUESTED");
        var assigned = Stage is CheckStage.Checking or CheckStage.AppealChecking;
        if (assigned)
        {
            if (!admin || token is not null) RequireOwner(actor, Required.Text(token), now, admin);
        }
        else if (!admin || Stage is not (CheckStage.Pending or CheckStage.Checked or CheckStage.AppealPending))
            throw new DomainFailure("RETAKE_NOT_AVAILABLE");

        Retake = new(Required.Text(id), actor, now, now >= game.SubmissionDeadline || Verdict is not null,
            Stage is CheckStage.AppealChecking or CheckStage.AppealPending);
        Invalidate();
        Stage = CheckStage.AwaitingRetake;
    }

    public void ApproveRetake(string requestId, string admin, string reason)
    {
        var request = RequireRetake(requestId);
        if (request.ApprovedBy is null)
            Retake = request with { ApprovedBy = admin, ApprovalReason = Required.Text(reason) };
    }

    // This transition is permitted only after Intake has durably fenced the
    // request. The discarded lease is never restored.
    public void CancelRetake(string requestId, string actor, string reason, DateTimeOffset now)
    {
        var request = RequireRetake(requestId);
        cancelledRetakes.Add(new(request, Required.Text(actor), Required.Text(reason), now, Receipt.ImageVersion));
        Retake = null;
        Invalidate();
        Stage = request.ResumeAppeal ? CheckStage.AppealPending : Verdict is not null ? CheckStage.Checked : CheckStage.Pending;
    }

    public bool ApplyRetake(string requestId, string receiptId, string blankId, string gameId, int imageVersion)
    {
        if (receiptId != Receipt.Id || blankId != Receipt.BlankId || gameId != Receipt.GameId || imageVersion < 2)
            throw new DomainFailure("RETAKE_MISMATCH", FailureKind.Validation);
        // A lower version is not proof that this particular ticket succeeded.
        // A genuine replay is acknowledged only for the exact previously applied ticket.
        if (appliedRetakes.Any(r => r.Id == requestId && r.ImageVersion == imageVersion)) return false;
        var request = RequireRetake(requestId);
        if (imageVersion != Receipt.ImageVersion + 1) throw new DomainFailure("RETAKE_VERSION_CONFLICT");
        if (request.RequiresApproval && request.ApprovedBy is null)
            throw new DomainFailure("RETAKE_APPROVAL_REQUIRED");
        Receipt = Receipt with
        {
            ImageVersion = imageVersion,
            ImageRef = $"/receipts/{Receipt.Id}/image/versions/{imageVersion}"
        };
        Verdict = null;
        Retake = null;
        appliedRetakes.Add(new(requestId, imageVersion));
        Stage = request.ResumeAppeal ? CheckStage.AppealPending : CheckStage.Pending;
        return true;
    }

    public void CorrectOwn(string actor, int expectedRevision, Verdict verdict, DateTimeOffset now, bool hasAppeal)
    {
        RequireRevision(expectedRevision);
        if (hasAppeal || Stage != CheckStage.Checked || Verdict is null || history.LastOrDefault()?.ActorId != actor)
            throw new DomainFailure("SELF_CORRECTION_NOT_AVAILABLE");
        if (Verdict == verdict) throw new DomainFailure("VERDICT_UNCHANGED", FailureKind.Validation);
        Append(verdict, actor, now, null);
    }

    public void RequireRevision(int expected)
    {
        if (expected != Revision) throw new DomainFailure("REVISION_CONFLICT");
    }

    public void RequireImageVersion(int? expected)
    {
        // Older clients may omit the initial version only; after a retake the
        // verdict revision may still be unchanged, so the photo must be fenced separately.
        if (expected is < 1) throw new DomainFailure("VALIDATION_ERROR", FailureKind.Validation);
        if ((expected ?? 1) != Receipt.ImageVersion) throw new DomainFailure("IMAGE_VERSION_CONFLICT");
    }

    private PhotoRetake RequireRetake(string id) =>
        Retake is { } request && request.Id == id ? request : throw new DomainFailure("RETAKE_NOT_AVAILABLE");
}
