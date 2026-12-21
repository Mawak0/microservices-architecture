using System.Globalization;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
namespace Olympiad.Review.Api;
internal static class CheckEndpoints
{
    public static void Map(WebApplication app)
    {
        app.MapPost("/integrations/receipts", async (HttpContext c, ReceiveReceipt handler) =>
        {
            var e = await Transport.Body<Incoming<ReceiptData>>(c);
            if (e.Type != "ReceiptAccepted" || e.AggregateId != e.Data.ReceiptId)
                throw new DomainFailure("VALIDATION_ERROR", FailureKind.Validation);
            if(e.ProcessVersion!=1) throw new DomainFailure("PROCESS_VERSION_UNSUPPORTED",FailureKind.Validation);
            var committed=await handler.Execute(await Transport.Identity(c),
                Required.Text(e.EventId), e.Data.Receipt(), c.RequestAborted);
            if(e.OperationId is { } operation)
            {
                c.Response.Headers["Operation-Id"]=operation;
                c.Response.Headers["Process-Version"]=e.ProcessVersion.ToString(System.Globalization.CultureInfo.InvariantCulture);
                c.Response.Headers["Checkpoint"]="ReviewRegistered";
            }
            return Transport.Reply(committed);
        }).WithMetadata(new Roles("integration"));
        app.MapGet("/task-statistics", async (HttpContext c, ITaskStatistics reader) =>
        {
            c.Response.Headers.CacheControl = "private, no-store";
            var query = c.Request.Query;
            if (query["gameId"].Count != 1 || query["taskId"].Count > 1)
                throw new DomainFailure("VALIDATION_ERROR", FailureKind.Validation);
            var task = query.ContainsKey("taskId") ? Required.Text(query["taskId"].ToString()) : null;
            var items = await reader.Read(Transport.GameQuery(c), task, c.RequestAborted);
            return Results.Ok(new { items });
        }).WithMetadata(new Roles("admin"));
        app.MapGet("/checks/{id}/guide", async (string id, HttpContext c, CheckQueries queries, ITaskAnswers tasks) =>
        {
            c.Response.Headers.CacheControl = "private, no-store";
            var check = await queries.Get(id, c.RequestAborted);
            return Results.Ok(await tasks.Guide(check.TaskId, c.RequestAborted));
        }).WithMetadata(new Roles("checker"));
        app.MapGet("/rechecks", async (HttpContext c, Rechecks handler) =>
        {
            c.Response.Headers.CacheControl = "no-store";
            return Results.Ok(await handler.Preview(Transport.GameQuery(c),
                c.Request.Query["taskId"].ToString(), c.RequestAborted));
        }).WithMetadata(new Roles("admin"));
        app.MapPost("/rechecks", async (HttpContext c, Rechecks handler) =>
        {
            var body = await Transport.Body<RecheckRequest>(c);
            return Transport.Reply(await handler.Execute(await Transport.Identity(c), body, c.RequestAborted));
        }).WithMetadata(new Roles("admin"));
        app.MapGet("/checks", async (HttpContext c, ICheckPageReader reader, IClock clock) =>
        {
            var gameId = Transport.GameQuery(c);
            var query = c.Request.Query;
            var limit = CheckPage.DefaultLimit;
            long cursor = 0;
            if (query.TryGetValue("limit", out var size) &&
                (!int.TryParse(size, NumberStyles.None, CultureInfo.InvariantCulture, out limit) ||
                 limit is < 1 or > CheckPage.MaxLimit))
                throw new DomainFailure("VALIDATION_ERROR", FailureKind.Validation);
            if (query.TryGetValue("cursor", out var after) &&
                !long.TryParse(after, NumberStyles.None, CultureInfo.InvariantCulture, out cursor))
                throw new DomainFailure("VALIDATION_ERROR", FailureKind.Validation);

            var now = await clock.Now(c.RequestAborted);
            return Results.Json(await reader.Read(gameId, cursor, limit, now, c.RequestAborted));
        }).WithMetadata(new Roles("checker"));
        app.MapGet("/checks/{id}", async (string id, HttpContext c, CheckQueries queries) =>
            Results.Json(await queries.Get(id, c.RequestAborted))).WithMetadata(new Roles("checker", "integration"));
        app.MapPost("/checks/next", async (HttpContext c, CheckAssignments handler) =>
        {
            var request = await Transport.Body<GameRequest>(c);
            return Transport.Reply(await handler.Next(await Transport.Identity(c),
                Required.Text(request.GameId), c.RequestAborted));
        }).WithMetadata(new Roles("checker"));
        app.MapPost("/checks/{id}/claim", async (string id, HttpContext c, CheckAssignments handler) =>
            Transport.Reply(await handler.Claim(await Transport.Identity(c), id, c.RequestAborted)))
            .WithMetadata(new Roles("checker"));
        app.MapPost("/checks/{id}/renew", async (string id, HttpContext c, CheckAssignments handler) =>
            Transport.Reply(await handler.Renew(await Transport.Identity(c), id, Transport.Token(c), c.RequestAborted)))
            .WithMetadata(new Roles("checker"));
        app.MapPost("/checks/{id}/release", async (string id, HttpContext c, CheckAssignments handler) =>
            Transport.Reply(await handler.Release(await Transport.Identity(c), id, Transport.Token(c),
                Transport.MayReleaseOtherOwner(c), c.RequestAborted)))
            .WithMetadata(new Roles("checker"));
        app.MapPost("/checks/{id}/verdict", async (string id, HttpContext c, RecordVerdict handler) =>
        {
            var request = await Transport.Body<VerdictRequest>(c);
            return Transport.Reply(await handler.Execute(await Transport.Identity(c), id, Transport.Token(c),
                Verdicts.Parse(request.Verdict), c.RequestAborted));
        }).WithMetadata(new Roles("checker"));
        app.MapPost("/checks/{id}/corrections", async (string id, HttpContext c, CorrectVerdict handler) =>
        {
            var request = await Transport.Body<CorrectionRequest>(c);
            return Transport.Reply(await handler.Execute(await Transport.Identity(c), id,
                Verdicts.Parse(request.Verdict), Required.Text(request.Reason), c.RequestAborted, request.Revision, request.ImageVersion));
        }).WithMetadata(new Roles("admin"));
    }
}
