using System.Runtime.ExceptionServices;

namespace Olympiad.Materials.Application;

/// <summary>At-least-once publication with fenced, persisted retries and stable event identity.</summary>
public sealed class PublishOutbox(IMaterialsTransactions transactions, IEventPublisher publisher, TimeProvider? timeProvider = null)
{
    // Delivery leases use elapsed wall time, not the business clock (which can
    // be frozen by contract tests or differ from the time of an event).
    private readonly TimeProvider clock = timeProvider ?? TimeProvider.System;
    private static readonly TimeSpan Lease = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan PublishTimeout = TimeSpan.FromSeconds(20);

    public async Task<int> ExecuteAsync(CancellationToken cancellationToken)
    {
        var delivered = 0;
        ExceptionDispatchInfo? firstFailure = null;
        for (var i = 0; i < 100; i++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var now = clock.GetUtcNow();
            var delivery = await transactions.ExecuteAsync((s, ct) =>
                s.Outbox.ClaimNextAsync(Guid.NewGuid().ToString(), now, now.Add(Lease), ct), cancellationToken);
            if (delivery is null) break;

            // No dependency calls are made inside a database transaction.
            using var attempt = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            attempt.CancelAfter(PublishTimeout);
            try { await publisher.PublishAsync(delivery.Event, attempt.Token); }
            catch (Exception exception) when (!cancellationToken.IsCancellationRequested)
            {
                var failedAt = clock.GetUtcNow();
                var retryAt = failedAt.Add(RetryDelay(delivery.Attempt));
                await transactions.ExecuteAsync((s, ct) =>
                    s.Outbox.RetryAsync(delivery.Event.EventId, delivery.WorkerToken, failedAt, retryAt, ct), cancellationToken);
                firstFailure ??= ExceptionDispatchInfo.Capture(exception);
                // A failed event postpones only its own aggregate. Other due
                // events must be able to progress even while it is unavailable.
                continue;
            }

            var completedAt = clock.GetUtcNow();
            if (await transactions.ExecuteAsync((s, ct) =>
                s.Outbox.CompleteAsync(delivery.Event.EventId, delivery.WorkerToken, completedAt, ct), cancellationToken))
                delivered++;
        }
        // Keep the background worker's failure logging, but only after
        // processing the other eligible events in this batch.
        firstFailure?.Throw();
        return delivered;
    }

    private static TimeSpan RetryDelay(int attempt) =>
        TimeSpan.FromMilliseconds(Math.Min(60_000, 250 * (1 << Math.Min(attempt - 1, 8))));
}
