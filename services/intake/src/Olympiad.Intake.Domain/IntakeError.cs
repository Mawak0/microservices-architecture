namespace Olympiad.Intake.Domain;

public enum IntakeError
{
    ValidationError, InvalidImage, QrUnreadable, QrMismatch, InvalidQr,
    LegibilityNotConfirmed, BlankAlreadyAccepted, IntakeClosed,
    TeamNotAdmitted, StorageUnavailable, DependencyUnavailable,
    IdempotencyKeyReused, AdmissionVersionMismatch, DeadlineNotReached,
    LateAdmissionActive, NotFound, IntakeBusy, RetakeApprovalRequired, RetakeConflict
}

public sealed class IntakeException(IntakeError error, string message) : Exception(message)
{
    public bool AmbiguousCode { get; init; }
    public IntakeError Error { get; } = error;
    public bool IsRetryable => Error is IntakeError.StorageUnavailable or IntakeError.DependencyUnavailable or IntakeError.IntakeBusy;
    public string? CompensationResourceId { get; init; }
}
