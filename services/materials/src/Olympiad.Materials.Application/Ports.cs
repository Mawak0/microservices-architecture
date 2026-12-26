using Olympiad.Materials.Domain;

namespace Olympiad.Materials.Application;

public interface IGameMaterialsGateway { Task<GameMaterials> GetAsync(string id, CancellationToken cancellationToken); }
public interface ITeamAdmissionGateway { Task<TeamAdmission> GetAsync(string id, CancellationToken cancellationToken); }
public interface ITaskStatementGateway { Task<string> GetStatementAsync(string taskId, CancellationToken cancellationToken); }
public interface ITemplateRepository { Task<MaterialTemplate> GetAsync(string key, CancellationToken cancellationToken); }
public interface IBlankTokenProtector
{
    string Protect(BlankIdentity identity);
    BlankIdentity? Unprotect(string token);
}
public interface IClock { Task<DateTimeOffset> UtcNowAsync(CancellationToken cancellationToken); }
public interface IPdfRenderer
{
    /// <exception cref="AnswerSheetOverflowException">An answer sheet cannot fit on one page.</exception>
    Task<byte[]> RenderAsync(PrintSnapshot snapshot, CancellationToken cancellationToken);
}
public sealed class AnswerSheetOverflowException() : Exception("The answer sheet does not fit on one A4 page. Shorten its template or fields.");
public sealed record PrintArtifact(string Key, string ContentType, long Size, string Sha256);
public interface IPrintArtifactStorage
{
    /// <exception cref="ArgumentException">The payload violates permanent storage validation constraints.</exception>
    /// <exception cref="DependencyUnavailableException">Storage could not confirm persistence; retry later.</exception>
    Task<PrintArtifact> SaveAsync(string jobId, string workerToken, byte[] bytes, CancellationToken cancellationToken);
    Task<byte[]> ReadAsync(PrintArtifact artifact, CancellationToken cancellationToken);
}

public interface IBlankRepository
{
    Task<long> ReserveNumbersAsync(int count, CancellationToken cancellationToken);
    Task AddAsync(AnswerBlank blank, CancellationToken cancellationToken);
    Task<AnswerBlank?> FindAsync(string id, CancellationToken cancellationToken);
    Task<AnswerBlank?> FindByTokenAsync(string token, CancellationToken cancellationToken);
}
public interface IKitRepository
{
    Task<TeamKit?> FindAsync(string id, CancellationToken cancellationToken);
    Task<TeamKit?> FindForTeamAsync(string gameId, string teamId, CancellationToken cancellationToken);
    Task AddAsync(TeamKit kit, CancellationToken cancellationToken);
}
public interface IPrintJobRepository
{
    Task<PrintJob?> FindReusableAsync(string game, string? team, PrintSnapshot snapshot, CancellationToken ct)
        => Task.FromResult<PrintJob?>(null);
    Task AddAsync(PrintJob job, CancellationToken cancellationToken);
    Task<PrintJob?> FindAsync(string id, CancellationToken cancellationToken);
    Task<PrintJob?> FindNextPendingAsync(DateTimeOffset now, CancellationToken cancellationToken);
    Task SaveAsync(PrintJob job, CancellationToken cancellationToken);
    Task StoreArtifactAsync(string jobId, PrintArtifact artifact, CancellationToken cancellationToken);
    Task<PrintArtifact?> FindArtifactAsync(string jobId, CancellationToken cancellationToken);
}
public sealed record IdempotencyRecord(string Scope, string Key, string Fingerprint, IReadOnlyList<string> ResourceIds,
    PrintStatus? SubmittedPrintStatus = null);
public interface IIdempotencyRepository
{
    Task<IdempotencyRecord?> FindAsync(string scope, string key, CancellationToken cancellationToken);
    Task AddAsync(IdempotencyRecord record, CancellationToken cancellationToken);
}

public sealed record MaterialEvent(string EventId, string Type, DateTimeOffset OccurredAt, string AggregateId,
    string GameId, string? TeamId, string? KitId = null, IReadOnlyList<string>? BlankIds = null,
    string? PrintJobId = null, string? ArtifactUrl = null, string? TemplateKey = null);
public sealed record OutboxDelivery(MaterialEvent Event, string WorkerToken, int Attempt);
public interface IOutboxRepository
{
    Task AddAsync(MaterialEvent message, CancellationToken cancellationToken);
    Task<IReadOnlyList<MaterialEvent>> GetPendingAsync(int limit, CancellationToken cancellationToken);
    Task<OutboxDelivery?> ClaimNextAsync(string workerToken, DateTimeOffset now, DateTimeOffset leaseUntil, CancellationToken cancellationToken);
    Task<bool> CompleteAsync(string eventId, string workerToken, DateTimeOffset now, CancellationToken cancellationToken);
    Task<bool> RetryAsync(string eventId, string workerToken, DateTimeOffset now, DateTimeOffset retryAt, CancellationToken cancellationToken);
}
public interface IEventPublisher { Task PublishAsync(MaterialEvent message, CancellationToken cancellationToken); }

/// <summary>One short atomic unit. No gateway or renderer calls run inside this boundary.</summary>
public interface IMaterialsSession
{
    IBlankRepository Blanks { get; }
    IKitRepository Kits { get; }
    IPrintJobRepository PrintJobs { get; }
    IIdempotencyRepository Idempotency { get; }
    IOutboxRepository Outbox { get; }
}
public interface IMaterialsTransactions
{
    Task<T> ExecuteAsync<T>(Func<IMaterialsSession, CancellationToken, Task<T>> action, CancellationToken cancellationToken);
}
