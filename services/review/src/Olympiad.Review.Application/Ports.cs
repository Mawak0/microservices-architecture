using Olympiad.Review.Domain;
namespace Olympiad.Review.Application;
public interface IClock { Task<DateTimeOffset> Now(CancellationToken cancellationToken); }
public interface IGameProfiles { Task<GameProfile> Get(string id, CancellationToken cancellationToken); }
public interface IAcceptedReceipts { Task<Receipt> Get(string id, CancellationToken cancellationToken); }
public sealed record TaskGuide(string TaskId, string? Statement, bool? MultipleAnswersAllowed, string? CheckerHint);
public interface ITaskAnswers
{
    Task<string> Get(string taskId, CancellationToken cancellationToken);
    Task<TaskGuide> Guide(string taskId, CancellationToken ct) =>
        Task.FromResult(new TaskGuide(taskId, null, null, null));
}
public sealed record AuthenticatedActor(string Id, IReadOnlyList<string> Roles);
public interface IIdentityProvider { Task<AuthenticatedActor?> Authenticate(string token, CancellationToken cancellationToken); }

public interface ICheckRepository
{
    AnswerCheck? Find(string id);
    AnswerCheck? FindForUpdate(string id);
    AnswerCheck? FindByReceipt(string receiptId);
    IReadOnlyList<AnswerCheck> ForGame(string gameId);
    AnswerCheck? NextAvailable(string gameId, DateTimeOffset now, bool appeal);
    int CountAssigned(string actorId, DateTimeOffset now);
    void Save(AnswerCheck check);
}
public interface IAppealRepository
{
    Appeal? Find(string id);
    bool Exists(string gameId, string teamId, string taskId);
    Appeal? FindByCheck(string checkId);
    IReadOnlyList<Appeal> ForGame(string gameId);
    void Save(Appeal appeal);
}
public interface IQuotaRepository { GameAppealQuota Get(string gameId); void Save(GameAppealQuota quota); }
public interface ICompletionRepository
{
    GameReviewCompletion Get(string gameId);
    IReadOnlyList<string> TrackedGames();
    CompletionFacts Facts(string gameId, IReadOnlyList<string>? manifest);
    void Save(GameReviewCompletion completion);
}
public interface IIncomingEvents { string? ReceiptForEvent(string eventId); void RememberReceipt(string eventId, string receiptId); }
public interface IEventOutbox { void Add(ReviewEvent message); }
public interface IReviewSession
{
    ICheckRepository Checks { get; }
    IAppealRepository Appeals { get; }
    IQuotaRepository Quotas { get; }
    ICompletionRepository Completions { get; }
    IIncomingEvents Inbox { get; }
    IEventOutbox Events { get; }
}
public sealed record CommandIdentity(string ActorId, string Operation, string Key, string Fingerprint);
public sealed record Outcome<T>(T Value, bool Created = false);
public interface ITransactions
{
    Task<Outcome<T>> RunAssignment<T>(CommandIdentity identity,
        Func<IReviewSession, Task<Outcome<T>>> action, CancellationToken ct) => RunAsync(identity, action, ct);
    Task<Outcome<T>> RunVerdict<T>(CommandIdentity identity, string id, IClock clock,
        Func<IReviewSession, AnswerCheck, DateTimeOffset, Outcome<T>> action, CancellationToken ct) =>
        RunAsync(identity, async s => action(s, s.CheckForUpdate(id), await clock.Now(ct)), ct);
    Task<Outcome<T>?> Replay<T>(CommandIdentity identity, CancellationToken cancellationToken);
    Task<Outcome<T>> Run<T>(CommandIdentity? identity,
        Func<IReviewSession, Outcome<T>> action, CancellationToken cancellationToken);
    Task<Outcome<T>> RunAsync<T>(CommandIdentity? identity,
        Func<IReviewSession, Task<Outcome<T>>> action, CancellationToken cancellationToken);
}
public interface IEventPublisher { Task Publish(ReviewEvent message, CancellationToken cancellationToken); }
public interface IOutboxDelivery { Task<int> Drain(CancellationToken cancellationToken); }

public abstract record EventData(string GameId, int AdmissionVersion);
public sealed record VerdictEventData(string GameId, int AdmissionVersion, string CheckId,
    string ReceiptId, string BlankId, string TeamId, string TaskId, string Verdict, int Revision, int ImageVersion = 1)
    : EventData(GameId, AdmissionVersion);
public sealed record AppealEventData(string GameId, int AdmissionVersion, string AppealId,
    string CheckId, string TeamId, string TaskId, string? Outcome = null)
    : EventData(GameId, AdmissionVersion);
public sealed record ReturnedUsageData(string GameId, int AdmissionVersion, string AppealId, int Amount = 1)
    : EventData(GameId, AdmissionVersion);
public sealed record CompletionEventData(string GameId, int AdmissionVersion, IReadOnlyList<string> ReceiptIds)
    : EventData(GameId, AdmissionVersion);
public sealed record ReviewEvent(string EventId, string Type, DateTimeOffset OccurredAt,
    string AggregateId, EventData Data);
