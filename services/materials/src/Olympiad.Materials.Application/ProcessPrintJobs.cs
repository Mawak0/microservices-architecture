using System.Runtime.ExceptionServices;
using Olympiad.Materials.Domain;

namespace Olympiad.Materials.Application;

public sealed class ProcessPrintJobs(IMaterialsTransactions transactions, IPdfRenderer renderer, IClock clock, IPrintArtifactStorage artifacts)
{
    public async Task<bool> ExecuteNextAsync(CancellationToken cancellationToken)
    {
        var now = await clock.UtcNowAsync(cancellationToken);
        var token = Guid.NewGuid().ToString();
        var job = await transactions.ExecuteAsync(async (s, ct) =>
        {
            var candidate = await s.PrintJobs.FindNextPendingAsync(now, ct);
            if (candidate is null || !candidate.TryStart(token, now, TimeSpan.FromMinutes(10))) return null;
            await s.PrintJobs.SaveAsync(candidate, ct); return candidate;
        }, cancellationToken);
        if (job is null) return false;
        byte[] bytes;
        try { bytes = await renderer.RenderAsync(job.Snapshot, cancellationToken); }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch (AnswerSheetOverflowException exception)
        {
            await FailOwnedAsync(job.Id, token, new("PDF_ANSWER_SHEET_OVERFLOW", exception.Message), cancellationToken);
            return true;
        }
        catch (Exception exception)
        {
            await FailOwnedAsync(job.Id, token,
                new("PDF_RENDER_FAILED", $"PDF rendering failed: {exception.GetType().Name}"), cancellationToken);
            return true;
        }
        // Upload outside the local database transaction. A stale worker gets its own immutable object key.
        PrintArtifact artifact;
        try { artifact = await artifacts.SaveAsync(job.Id, token, bytes, cancellationToken); }
        catch (DependencyUnavailableException)
        {
            await transactions.ExecuteAsync(async (s, ct) =>
            {
                var current = await s.PrintJobs.FindAsync(job.Id, ct) ?? throw new InvalidOperationException("Missing print job.");
                if (!current.RetryStorage(token, await clock.UtcNowAsync(ct))) return false;
                await s.PrintJobs.SaveAsync(current, ct);
                return true;
            }, cancellationToken);
            return true;
        }
        catch (ArgumentException)
        {
            // SaveAsync rejected the artifact itself, not the availability of storage.
            // Repeating the same rendering/upload cannot repair an invalid payload.
            await FailOwnedAsync(job.Id, token,
                new("PDF_ARTIFACT_INVALID", "The rendered PDF violates storage validation constraints."), cancellationToken);
            return true;
        }
        await transactions.ExecuteAsync(async (s, ct) =>
        {
            var current = await s.PrintJobs.FindAsync(job.Id, ct) ?? throw new InvalidOperationException("Missing print job.");
            var completedAt = await clock.UtcNowAsync(ct);
            if (!current.OwnsLease(token, completedAt)) return false;
            var artifactUrl = $"/print-jobs/{job.Id}/artifact";
            current.Complete(token, completedAt, artifactUrl);
            await s.PrintJobs.StoreArtifactAsync(job.Id, artifact, ct);
            await s.PrintJobs.SaveAsync(current, ct);
            await s.Outbox.AddAsync(new(Guid.NewGuid().ToString(), "PrintPdfPrepared", completedAt, current.Id,
                current.GameId, current.TeamId, PrintJobId: current.Id, ArtifactUrl: artifactUrl, TemplateKey: current.Snapshot.Template.Key), ct);
            return true;
        }, cancellationToken);
        return true;
    }

    private Task<bool> FailOwnedAsync(string jobId, string token, PrintFailure failure, CancellationToken cancellationToken) =>
        transactions.ExecuteAsync(async (s, ct) =>
        {
            var current = await s.PrintJobs.FindAsync(jobId, ct) ?? throw new InvalidOperationException("Missing print job.");
            var failedAt = await clock.UtcNowAsync(ct);
            if (!current.OwnsLease(token, failedAt)) return false;
            current.Fail(token, failedAt, failure);
            await s.PrintJobs.SaveAsync(current, ct);
            return true;
        }, cancellationToken);
}

public sealed class PublishOutbox(IMaterialsTransactions transactions, IEventPublisher publisher)
{
    public async Task<int> ExecuteAsync(CancellationToken cancellationToken)
    {
        var pending = await transactions.ExecuteAsync((s, ct) => s.Outbox.GetPendingAsync(100, ct), cancellationToken);
        ExceptionDispatchInfo? firstFailure = null;
        var delivered = 0;
        foreach (var message in pending)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try { await publisher.PublishAsync(message, cancellationToken); }
            catch (Exception exception) when (!cancellationToken.IsCancellationRequested)
            {
                firstFailure ??= ExceptionDispatchInfo.Capture(exception);
                continue;
            }
            await transactions.ExecuteAsync(async (s, ct) => { await s.Outbox.MarkDeliveredAsync(message.EventId, ct); return true; }, cancellationToken);
            delivered++;
        }
        firstFailure?.Throw();
        return delivered;
    }
}
