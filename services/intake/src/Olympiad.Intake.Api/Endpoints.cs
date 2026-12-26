using System.Security.Cryptography;
using Olympiad.Http;
using System.Text.Json;
using System.Text.Json.Serialization;
using Olympiad.Intake.Application;
using Olympiad.Intake.Domain;

namespace Olympiad.Intake.Api;

internal static class Endpoints
{
    private static readonly System.Diagnostics.ActivitySource Operations = new("Olympiad.Operations");
    private static readonly JsonSerializerOptions InputJson = new(JsonSerializerDefaults.Web)
    { PropertyNameCaseInsensitive = false, UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow };

    public static void MapIntake(this WebApplication app)
    {
        app.MapGet("/health", () => Results.Ok(new { status = "ok", service = "intake" }));
        app.MapPut("/intake-sessions/{gameId}", async (string gameId, HttpContext context, SynchronizeIntake useCase) =>
        {
            var request = await ReadAsync<AdmissionRequest>(context);
            ValidateVersion(request.AdmissionVersion);
            return Results.Ok(await useCase.ExecuteAsync(gameId, request.AdmissionVersion, Identity(context, request), context.RequestAborted));
        }).WithMetadata(new RequiredRoles("integration"));
        app.MapPost("/intake-sessions/{gameId}/close", async (string gameId, HttpContext context, CloseIntake useCase) =>
        {
            var request = await ReadAsync<AdmissionRequest>(context);
            ValidateVersion(request.AdmissionVersion);
            return Results.Ok(await useCase.ExecuteAsync(gameId, request.AdmissionVersion, Identity(context, request), context.RequestAborted));
        }).WithMetadata(new RequiredRoles("integration"));
        app.MapGet("/intake-sessions/{gameId}", async (string gameId, HttpContext context, GetIntakeSession useCase) =>
            Results.Ok(await useCase.ExecuteAsync(gameId, context.RequestAborted))).WithMetadata(new RequiredRoles("observer", "integration"));
        app.MapPost("/receipts/manual", async (HttpContext context, AcceptBlank useCase) =>
        {
            using var sample = Operations.StartActivity("submission.process");
            var request = await ReadAsync<ManualRequest>(context);
            var result = await useCase.ExecuteAsync(request.Parse(), Identity(context, request), context.RequestAborted);
            return Results.Json(ReceiptResponse.From(result.Receipt), statusCode: result.Replayed ? 200 : 201);
        }).WithMetadata(new RequiredRoles("observer"));
        app.MapPost("/receipts", async (HttpContext context, AcceptBlank useCase) =>
        {
            using var sample = Operations.StartActivity("submission.process");
            var request = await ReadAsync<BlankRequest>(context);
            var result = await useCase.ExecuteAsync(ParseUpload(request),
                Identity(context, request), context.RequestAborted);
            return Results.Json(ReceiptResponse.From(result.Receipt), statusCode: result.Replayed ? 200 : 201);
        }).WithMetadata(new RequiredRoles("observer"));
        app.MapGet("/receipts", async (HttpContext c, IReceiptWorklistReader reader) =>
        {
            if (!PrivateResponses.TryPage(c.Request, out var offset, out var limit))
                throw new IntakeException(IntakeError.ValidationError, "Invalid pagination.");
            string? Filter(string key) => c.Request.Query[key].FirstOrDefault();
            var search = new ReceiptSearch(Required(Filter("gameId")),Filter("teamId"),Filter("taskId"),
                Filter("blankId"),Filter("id"),offset,limit);
            var rows = await reader.SearchAsync(search, c.RequestAborted);
            return PrivateResponses.Revalidate(c, ((Actor)c.Items[typeof(Actor)]!).UserId, new
            {
                items = rows.Take(limit).ToArray(),
                nextOffset = rows.Count > limit ? (int?)(offset + limit) : null
            });
        }).WithMetadata(new RequiredRoles("observer"));
        app.MapPost("/receipts/status", async (HttpContext c, PreviewBlank handler) =>
        {
            var request = await ReadAsync<PreviewRequest>(c);
            c.Response.Headers.CacheControl = "no-store";
            return Results.Ok(await handler.StatusAsync(Required(request.GameId), Required(request.QrToken), c.RequestAborted));
        }).WithMetadata(new RequiredRoles("observer"));
        app.MapPost("/receipts/preview", async (HttpContext c, PreviewBlank handler, RetakeAdmission retakes) =>
        {
            var request = await ReadAsync<PreviewRequest>(c);
            var gameId = Required(request.GameId);
            var qrToken = Required(request.QrToken);
            var result = request.Retake is { } retake
                ? await retakes.PreviewAsync(gameId, qrToken,
                    new(Required(retake.ReceiptId), Required(retake.CheckId), Required(retake.RetakeId)), c.RequestAborted)
                : await handler.ExecuteAsync(gameId, qrToken, c.RequestAborted);
            return Results.Ok(result);
        }).WithMetadata(new RequiredRoles("observer"));
        app.MapPost("/integrations/retake-cancellations", async (HttpContext c, CancelRetakeUpload handler) =>
        {
            var request = await ReadAsync<RetakeCancellation>(c);
            Required(request.RetakeId); Required(request.ReceiptId); Required(request.GameId); Required(request.BlankId);
            ValidateVersion(request.ImageVersion);
            return Results.Ok(await handler.ExecuteAsync(request, c.RequestAborted));
        }).WithMetadata(new RequiredRoles("integration"));
        app.MapPost("/receipts/{id}/retakes", async (string id, HttpContext c, RetakeUpload handler) =>
        {
            var request = await ReadAsync<RetakeUploadRequest>(c);
            byte[] bytes;
            try { bytes = Convert.FromBase64String(Required(request.ImageBase64)); }
            catch (FormatException) { throw new IntakeException(IntakeError.InvalidImage, "Image is not valid base64."); }
            var actor = (Actor)c.Items[typeof(Actor)]!;
            var result = await handler.ExecuteAsync(id, new(Required(request.CheckId), Required(request.RetakeId),
                Required(request.QrToken), bytes, Required(request.ImageMediaType), request.LegibilityConfirmed),
                actor.UserId, Identity(c, request), c.RequestAborted);
            return Results.Ok(result);
        }).WithMetadata(new RequiredRoles("observer"));
        app.MapGet("/receipts/{id}/image/versions/{version:int}", async (string id, int version, HttpContext c, GetImage handler) =>
        {
            ValidateVersion(version);
            c.Response.Headers.CacheControl = "private, no-store";
            var image = await handler.ExecuteAsync(id, c.RequestAborted, version);
            return Results.File(image.Bytes, image.ContentType);
        }).WithMetadata(new RequiredRoles("observer", "checker", "integration"));
        app.MapGet("/receipts/{id}", async (string id, HttpContext context, GetReceipt useCase) =>
            Results.Ok(ReceiptResponse.From(await useCase.ExecuteAsync(id, context.RequestAborted))))
            .WithMetadata(new RequiredRoles("observer", "checker", "integration"));
        app.MapGet("/receipts/{id}/image", async (string id, HttpContext context, GetImage useCase) =>
        {
            context.Response.Headers.CacheControl = "private, no-store";
            var image = await useCase.ExecuteAsync(id, context.RequestAborted);
            return Results.File(image.Bytes, image.ContentType);
        }).WithMetadata(new RequiredRoles("observer", "checker", "integration"));
    }
    internal static void ValidateManual(ReadOnlyMemory<byte> body, ImageLimits limits)
    {
        var request = JsonSerializer.Deserialize<ManualRequest>(body.Span, InputJson)
            ?? throw new IntakeException(IntakeError.ValidationError, "A request body is required.");
        request.Parse().Validate(limits);
    }

    internal static void ValidateUpload(ReadOnlyMemory<byte> body, ImageLimits limits)
    {
        var request = JsonSerializer.Deserialize<BlankRequest>(body.Span, InputJson)
            ?? throw new IntakeException(IntakeError.ValidationError, "A request body is required.");
        ParseUpload(request).Validate(limits);
    }

    private static SubmitBlank ParseUpload(BlankRequest request)
    {
        if (request.QrToken is null || request.ImageBase64 is null || request.ImageMediaType is null)
            throw new IntakeException(IntakeError.ValidationError, "All required text fields must be strings.");
        byte[] image;
        try { image = Convert.FromBase64String(request.ImageBase64); }
        catch (FormatException) { throw new IntakeException(IntakeError.InvalidImage, "Image is not valid base64."); }
        return new(request.QrToken, image, request.ImageMediaType, request.LegibilityConfirmed, request.GameId);
    }

    private static async Task<T> ReadAsync<T>(HttpContext context) => await JsonSerializer.DeserializeAsync<T>(context.Request.Body, InputJson, context.RequestAborted)
        ?? throw new IntakeException(IntakeError.ValidationError, "A request body is required.");
    private static string Required(string? value) => !string.IsNullOrWhiteSpace(value) ? value
        : throw new IntakeException(IntakeError.ValidationError, "A nonempty identifier is required.");
    private sealed record RetakeUploadRequest
    {
        public required string CheckId { get; init; }
        public required string RetakeId { get; init; }
        public required string QrToken { get; init; }
        public required string ImageBase64 { get; init; }
        public required string ImageMediaType { get; init; }
        public required bool LegibilityConfirmed { get; init; }
    }
    private sealed record PreviewRequest(string GameId, string QrToken, RetakeSelection? Retake = null);
    private static void ValidateVersion(int version)
    { if (version < 1) throw new IntakeException(IntakeError.ValidationError, "Admission version must be positive."); }
    private static OperationIdentity Identity<T>(HttpContext context, T request)
    {
        var key = context.Request.Headers["Idempotency-Key"].ToString();
        if (string.IsNullOrWhiteSpace(key) || key.Length > 200)
            throw new IntakeException(IntakeError.ValidationError, "An Idempotency-Key of at most 200 characters is required.");
        var actor = (Actor)context.Items[typeof(Actor)]!;
        var fingerprint = Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(request, InputJson)));
        var process=context.Items[typeof(Olympiad.Workflows.Domain.ProcessSnapshot)] as Olympiad.Workflows.Domain.ProcessSnapshot;
        return new($"{actor.UserId}:{context.Request.Method}:{context.Request.Path}", key, fingerprint,process?.Id,process?.Version??1);
    }
    private sealed record AdmissionRequest { public required int AdmissionVersion { get; init; } }
    private sealed record ManualRequest(string GameId, string TeamId, string TaskId, string BlankId,
        string ImageBase64, string ImageMediaType, bool LegibilityConfirmed)
    {
        public SubmitBlank Parse()
        {
            if (new[] { GameId, TeamId, TaskId, BlankId, ImageBase64 }.Any(string.IsNullOrWhiteSpace))
                throw new IntakeException(IntakeError.ValidationError, "Select a specific issued blank and attach a photo.");
            try
            {
                return new("", Convert.FromBase64String(ImageBase64), ImageMediaType, LegibilityConfirmed,
                    GameId, Manual: new(GameId, TeamId, TaskId, BlankId));
            }
            catch (FormatException) { throw new IntakeException(IntakeError.InvalidImage, "Invalid base64."); }
        }
    }
    private sealed record BlankRequest
    {
        public required string QrToken { get; init; }
        public required string ImageBase64 { get; init; }
        public required string ImageMediaType { get; init; }
        public required bool LegibilityConfirmed { get; init; }
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? GameId { get; init; }
    }
    private sealed record ReceiptResponse(string Id, string BlankId, string GameId, int AdmissionVersion,
        string TeamId, string ImageRef, DateTimeOffset AcceptedAt, string TaskId, string TaskNumber)
    {
        public static ReceiptResponse From(Receipt receipt) => new(receipt.Id, receipt.Blank.BlankId, receipt.Blank.GameId,
            receipt.AdmissionVersion, receipt.Blank.TeamId, receipt.ImageRef, receipt.AcceptedAt, receipt.Blank.TaskId, receipt.Blank.TaskNumber);
    }
}
