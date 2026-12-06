namespace Olympiad.Materials.Domain;

public enum PrintStatus { Pending, Running, Completed, Failed }
public sealed record PrintFailure(string Code, string Message);
public sealed record ManifestEntry(string Kind, string Id);

public sealed class PrintJob
{
    public string Id { get; }
    public string GameId { get; }
    public string? TeamId { get; }
    public PrintSnapshot Snapshot { get; }
    public PrintStatus Status { get; private set; }
    public string? ArtifactUrl { get; private set; }
    public PrintFailure? Error { get; private set; }
    public string? ProcessingToken { get; private set; }
    public DateTimeOffset? ProcessingExpiresAt { get; private set; }
    public DateTimeOffset? NextAttemptAt { get; private set; }
    public int StorageFailures { get; private set; }
    public IReadOnlyList<ManifestEntry> Manifest => Snapshot.Blanks.Select(b => new ManifestEntry("answer-blank", b.Blank.Id))
        .Concat(Snapshot.Tasks.SelectMany(t => Enumerable.Repeat(new ManifestEntry("task-statement", t.Id), t.Copies))).ToArray();

    public PrintJob(string id, string gameId, string? teamId, PrintSnapshot snapshot,
        PrintStatus status = PrintStatus.Pending, string? artifactUrl = null, PrintFailure? error = null,
        string? processingToken = null, DateTimeOffset? processingExpiresAt = null, DateTimeOffset? nextAttemptAt = null, int storageFailures = 0)
    {
        Id = Guard.Id(id, nameof(id)); GameId = Guard.Id(gameId, nameof(gameId)); TeamId = teamId; Snapshot = snapshot;
        foreach (var b in Snapshot.Blanks) b.Blank.EnsurePrintableIn(gameId, teamId);
        if (!Enum.IsDefined(status) || (status == PrintStatus.Completed && string.IsNullOrWhiteSpace(artifactUrl)) ||
            (status == PrintStatus.Running && (string.IsNullOrWhiteSpace(processingToken) || processingExpiresAt is null)) ||
            (status == PrintStatus.Failed && error is null))
            throw new DomainException("VALIDATION_ERROR", "The restored print job has an inconsistent state.");
        Status = status; ArtifactUrl = artifactUrl; Error = error; ProcessingToken = processingToken; ProcessingExpiresAt = processingExpiresAt;
        NextAttemptAt = nextAttemptAt; StorageFailures = storageFailures;
    }

    public bool TryStart(string token, DateTimeOffset now, TimeSpan lease)
    {
        if (!(Status == PrintStatus.Pending && (NextAttemptAt is null || NextAttemptAt <= now)) &&
            !(Status == PrintStatus.Running && ProcessingExpiresAt <= now)) return false;
        if (lease <= TimeSpan.Zero) throw new DomainException("VALIDATION_ERROR", "Processing lease must be positive.");
        Status = PrintStatus.Running; ProcessingToken = Guard.Id(token, nameof(token)); ProcessingExpiresAt = now + lease; NextAttemptAt = null;
        return true;
    }

    public bool OwnsLease(string token, DateTimeOffset now) =>
        Status == PrintStatus.Running && ProcessingToken == token && ProcessingExpiresAt > now;

    public bool RetryStorage(string token, DateTimeOffset now)
    {
        if (!OwnsLease(token, now)) return false;
        StorageFailures = Math.Min(StorageFailures + 1, 6);
        NextAttemptAt = now.AddSeconds(Math.Min(30, 1 << (StorageFailures - 1)));
        Status = PrintStatus.Pending; ProcessingToken = null; ProcessingExpiresAt = null;
        return true;
    }

    public void Complete(string token, DateTimeOffset now, string artifactUrl)
    {
        EnsureOwnership(token, now); Status = PrintStatus.Completed; ArtifactUrl = Guard.Id(artifactUrl, nameof(artifactUrl));
        ProcessingToken = null; ProcessingExpiresAt = null;
    }
    public void Fail(string token, DateTimeOffset now, PrintFailure failure)
    {
        EnsureOwnership(token, now); Status = PrintStatus.Failed; Error = failure; ProcessingToken = null; ProcessingExpiresAt = null;
    }
    private void EnsureOwnership(string token, DateTimeOffset now)
    {
        if (!OwnsLease(token, now))
            throw new DomainException("PRINT_ASSIGNMENT_STALE", "This print attempt no longer owns the job.");
    }
}
