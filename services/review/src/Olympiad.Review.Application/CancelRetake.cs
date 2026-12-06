using Olympiad.Review.Domain;

namespace Olympiad.Review.Application;

public sealed record RetakeCancellationRequest(string RetakeId, string ReceiptId, string GameId, string BlankId, int ImageVersion);
public sealed record RetakeCancellationAck(string RetakeId, string ReceiptId, int ImageVersion, bool Cancelled);

public interface IRetakeCancellationGateway
{
    Task<RetakeCancellationAck> Cancel(RetakeCancellationRequest request, CancellationToken ct);
}

/// <summary>
/// The saved Review workflow retries the same cancellation until Intake confirms
/// its durable decision. Never remove a ticket before the upload is fenced.
/// </summary>
public sealed class CancelRetake(ITransactions transactions, IRetakeCancellationGateway intake, IClock clock)
{
    public async Task<Outcome<CheckView>> Execute(CommandIdentity identity, string checkId, string requestId,
        string reason, CancellationToken ct)
    {
        var replay = await transactions.Replay<CheckView>(identity, ct);
        if (replay is not null) return replay;
        Required.Text(reason);
        var ticket = (await transactions.Run<RetakeTicket>(null, session =>
        {
            var check = session.Check(checkId);
            RetakeActions.RequireMutable(session, check.Receipt.GameId);
            var current = RetakeTicket.From(check);
            if (current is null || current.Id != requestId) throw new DomainFailure("RETAKE_NOT_AVAILABLE");
            return new(current);
        }, ct)).Value;

        // All remote work is outside the local transaction. The Intake decision
        // arbitrates upload/cancel atomically and is itself safe to replay.
        var acknowledgement = await intake.Cancel(new(ticket.Id, ticket.ReceiptId, ticket.GameId,
            ticket.BlankId, ticket.ImageVersion), ct);
        if (acknowledgement.RetakeId != ticket.Id || acknowledgement.ReceiptId != ticket.ReceiptId ||
            acknowledgement.ImageVersion != ticket.ImageVersion)
            throw new DomainFailure("DEPENDENCY_INVALID_RESPONSE", FailureKind.Dependency);
        if (!acknowledgement.Cancelled) throw new DomainFailure("RETAKE_ALREADY_STORED");

        var now = await clock.Now(ct);
        return await transactions.Run(identity, session =>
        {
            var check = session.Check(checkId);
            RetakeActions.RequireMutable(session, check.Receipt.GameId);
            check.RequireImageVersion(ticket.ImageVersion);
            check.CancelRetake(requestId, identity.ActorId, reason, now);
            session.Checks.Save(check);
            return new Outcome<CheckView>(CheckView.From(check));
        }, ct);
    }
}
