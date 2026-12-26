using System.Text.Json;
using Npgsql;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
namespace Olympiad.Review.Infrastructure;
public sealed class NpgsqlTransactions(PostgresDatabase database) : ITransactions
{
    public Task<Outcome<T>?> Replay<T>(CommandIdentity identity, CancellationToken ct) =>
        database.Store.RunAsync((connection, transaction, token) =>
            Task.FromResult(Read<T>(new DatabaseScope(connection, transaction, token), identity)), ct);
    public Task<Outcome<T>> Run<T>(CommandIdentity? identity, Func<IReviewSession, Outcome<T>> action, CancellationToken ct) =>
        RunAsync(identity, session => Task.FromResult(action(session)), ct);
    public Task<Outcome<T>> RunAsync<T>(CommandIdentity? identity, Func<IReviewSession, Task<Outcome<T>>> action, CancellationToken ct) =>
        database.Store.RunAsync(async (connection, transaction, token) =>
        {
            var scope = new DatabaseScope(connection, transaction, token);
            if (identity is not null && Read<T>(scope, identity) is { } replay) return replay;
            var result = await action(new ReviewSession(scope));
            if (identity is not null) Remember(scope, identity, result);
            return result;
        }, ct);
    public Task<Outcome<T>> RunAssignment<T>(CommandIdentity identity,
        Func<IReviewSession, Task<Outcome<T>>> action, CancellationToken ct) =>
        database.Store.RunLockedAsync(async (connection, transaction, token) =>
        {
            var scope = new DatabaseScope(connection, transaction, token);
            // The capacity and idempotency keys span both queues and all games of one actor.
            // Take the lock BEFORE reading either. A separate statement sees the last commit.
            await using var actor = scope.Command("SELECT pg_advisory_xact_lock(7412, hashtext(@actor))",
                ("@actor", identity.ActorId));
            await actor.ExecuteNonQueryAsync(token);
            if (Read<T>(scope, identity) is { } replay) return replay;
            var result = await action(new ReviewSession(scope));
            Remember(scope, identity, result);
            return result;
        }, ct);

    public Task<Outcome<T>> RunVerdict<T>(CommandIdentity identity, string id, IClock clock,
        Func<IReviewSession, AnswerCheck, DateTimeOffset, Outcome<T>> action, CancellationToken ct) =>
        database.Store.RunLockedAsync(async (connection, transaction, token) =>
        {
            var scope = new DatabaseScope(connection, transaction, token);
            // Serialize only identical command keys. Different checks may update the same
            // atomic statistics counter without invalidating a serializable snapshot.
            await using var key = scope.Command("SELECT pg_advisory_xact_lock(hashtextextended(@key, 0))",
                ("@key", DatabaseScope.Serialize(new[] { identity.ActorId, identity.Operation, identity.Key })));
            await key.ExecuteNonQueryAsync(token);
            if (Read<T>(scope, identity) is { } replay) return replay;
            // Do not hold the check while calling the external clock. NOWAIT forces
            // a new time sample on retry if a competing writer owns the check.
            var now = await clock.Now(token);
            var snapshot = scope.Read<CheckSnapshot>("SELECT snapshot FROM checks WHERE id=@id FOR UPDATE NOWAIT", ("@id", id))
                ?? throw new DomainFailure("NOT_FOUND", FailureKind.Missing);
            var result = action(new ReviewSession(scope), AnswerCheck.Restore(snapshot), now);
            Remember(scope, identity, result);
            return result;
        }, ct);

    private static void Remember<T>(DatabaseScope scope, CommandIdentity identity, Outcome<T> result) =>
        scope.Execute("INSERT INTO idempotency(actor_id,operation,key,fingerprint,result) VALUES(@actor,@operation,@key,@fingerprint,@result)",
                ("@actor", identity.ActorId), ("@operation", identity.Operation), ("@key", identity.Key),
                ("@fingerprint", identity.Fingerprint), ("@result", DatabaseScope.Serialize(result)));

    private static Outcome<T>? Read<T>(DatabaseScope scope, CommandIdentity identity)
    {
        using var command = scope.Command("""
            SELECT fingerprint,result FROM idempotency WHERE actor_id=@actor AND operation=@operation AND key=@key
            """, ("@actor", identity.ActorId), ("@operation", identity.Operation), ("@key", identity.Key));
        using var reader = command.ExecuteReader();
        if (!reader.Read()) return null;
        if (reader.GetString(0) != identity.Fingerprint) throw new DomainFailure("IDEMPOTENCY_KEY_REUSED");
        return JsonSerializer.Deserialize<Outcome<T>>(reader.GetString(1), DatabaseScope.Json)!;
    }
}
internal sealed class ReviewSession : IReviewSession
{
    public ICheckRepository Checks { get; }
    public IAppealRepository Appeals { get; }
    public IQuotaRepository Quotas { get; }
    public ICompletionRepository Completions { get; }
    public IIncomingEvents Inbox { get; }
    public IEventOutbox Events { get; }
    public ReviewSession(DatabaseScope scope)
    {
        Checks = new CheckRepository(scope); Appeals = new AppealRepository(scope);
        Quotas = new QuotaRepository(scope); Completions = new CompletionRepository(scope);
        Inbox = new IncomingEvents(scope); Events = new EventOutbox(scope);
    }
}
