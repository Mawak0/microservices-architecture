using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Olympiad.Intake.Application;
using Olympiad.Intake.Domain;
using Olympiad.Intake.Infrastructure.Http;
using Olympiad.Intake.Infrastructure.Images;
using Olympiad.Intake.Infrastructure.Persistence;
using SkiaSharp;
using Xunit;
using ZXing;
using ZXing.QrCode;

namespace Olympiad.Intake.Tests;

/// <summary>Exercises the real HTTP pipeline, use cases, QR reader and PostgreSQL in one instrumented process.</summary>
public sealed class ApiTests
{
    [Fact]
    public async Task OnlyAdministratorSeesImageCacheMetrics()
    {
        await using var app = new ApiFixture();
        using var client = app.CreateClient();
        using var forbidden = await app.Send(client, HttpMethod.Get, "/monitoring/images", token: "checker");
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        using var allowed = await app.Send(client, HttpMethod.Get, "/monitoring/images", token: "admin");
        Assert.Equal(HttpStatusCode.OK, allowed.StatusCode);
        Assert.DoesNotContain("receiptId", await allowed.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task ManualIntakeRequiresUnambiguousBlankAndConflictsWithNormalDuplicate()
    {
        await using var app = new ApiFixture(workflows: true);
        using var client = app.CreateClient();
        using var live = await client.GetAsync("/health/live");
        Assert.Equal(HttpStatusCode.OK, live.StatusCode);
        await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        using var bitmap = new SKBitmap(200, 200);
        bitmap.Erase(SKColors.White);
        using var image = SKImage.FromBitmap(bitmap);
        using var bytes = image.Encode(SKEncodedImageFormat.Png, 100);
        var body = new { gameId = "game", teamId = "team", taskId = "task", blankId = "blank",
            imageBase64 = Convert.ToBase64String(bytes.ToArray()), imageMediaType = "image/png", legibilityConfirmed = true };
        const string path = "/receipts/manual";
        using var forbidden = await app.Send(client, HttpMethod.Post, path, body, "checker", "role");
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        using var invalid = await app.Send(client, HttpMethod.Post, path, body with { imageBase64 = "" }, "observer", "empty");
        Assert.Equal(HttpStatusCode.UnprocessableEntity, invalid.StatusCode);
        Task<HttpResponseMessage> Submit(string route, object request, string key) =>
            Olympiad.Testing.DurableHttp.Settled(() => app.Send(client, HttpMethod.Post, route, request, "observer", key));
        using var wrong = await Submit(path, body with { gameId = "other" }, "wrong");
        Assert.Equal(HttpStatusCode.UnprocessableEntity, wrong.StatusCode);
        var readable = JsonSerializer.SerializeToElement(app.Blank()).GetProperty("imageBase64").GetString()!;
        using var code = await Submit(path, body with { imageBase64 = readable }, "readable");
        Assert.Equal(HttpStatusCode.UnprocessableEntity, code.StatusCode);
        async Task<string?> Status(string actor)
        {
            using var response = await app.Send(client, HttpMethod.Post, "/receipts/status",
                new { gameId = "game", qrToken = "registered" }, actor);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.False(response.Headers.Contains("Operation-Id"));
            return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("status").GetString();
        }
        Assert.Equal("unregistered", await Status("observer"));
        using var accepted = await Submit(path, body, "manual");
        Assert.True(accepted.IsSuccessStatusCode, await accepted.Content.ReadAsStringAsync());
        using var replay = await Submit(path, body, "manual");
        Assert.Equal((await accepted.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString(),
            (await replay.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString());
        using var duplicate = await Submit("/receipts", app.Blank(), "normal");
        Assert.Equal(HttpStatusCode.Conflict, duplicate.StatusCode);
        Assert.Equal("accepted", await Status("multi"));
    }

    [Fact]
    public async Task UploadReceiptIsReadableAndReplaysWhileRecognitionIsBlocked()
    {
        using var decoder = new BlockingQrDecoder();
        await using var app = new ApiFixture(workflows: true, decoder: decoder);
        using var client = app.CreateClient();
        using var opened = await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 }));
        Assert.Equal(HttpStatusCode.OK, opened.StatusCode);
        var body = app.Blank();
        const string key = "slow-recognition";
        try
        {
            using var upload = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", key)
                .WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(HttpStatusCode.Accepted, upload.StatusCode);
            var path = upload.Headers.GetValues("Operation-Location").Single();
            Assert.Equal(path, upload.Headers.Location?.OriginalString);
            var original = await upload.Content.ReadFromJsonAsync<JsonElement>();
            await decoder.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            using var read = await app.Send(client, HttpMethod.Get, path, token: "observer");
            using var replay = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", key);
            Assert.Equal(HttpStatusCode.OK, read.StatusCode);
            Assert.Equal(HttpStatusCode.Accepted, replay.StatusCode);
            foreach (var response in new[] { read, replay })
            {
                var receipt = await response.Content.ReadFromJsonAsync<JsonElement>();
                Assert.Equal(original.GetProperty("operationId").GetString(), receipt.GetProperty("operationId").GetString());
                Assert.Equal(original.GetProperty("createdAt").GetString(), receipt.GetProperty("createdAt").GetString());
            }
            await Error(await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(legible: false), "observer", key),
                409, "IDEMPOTENCY_KEY_REUSED");
            await Error(await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(legible: false), "observer", "invalid"),
                422, "LEGIBILITY_NOT_CONFIRMED");
            Assert.False(app.Backend.FirstEvent.Task.IsCompleted);
        }
        finally { decoder.Release.Set(); }
        using var processed = await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Post, "/receipts", body, "observer", key));
        Assert.Equal(HttpStatusCode.OK, processed.StatusCode);
        Assert.Equal("blank", (await processed.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("blankId").GetString());
    }

    [Fact]
    public async Task ProductionCompositionStoresPrivateImageAndWaitsForMatchingCheckingAcknowledgement()
    {
        await using var app = new ApiFixture(workflows:true,production:true); using var client=app.CreateClient();
        using var opened=await Olympiad.Testing.DurableHttp.Settled(()=>app.Send(client,HttpMethod.Put,"/intake-sessions/game",new {admissionVersion=1},key:"open-production"));
        Assert.Equal(HttpStatusCode.OK,opened.StatusCode);
        var body=app.Blank();
        using var accepted=await Olympiad.Testing.DurableHttp.Settled(()=>app.Send(client,HttpMethod.Post,"/receipts",body,"observer","production-image"));
        Assert.Contains(accepted.StatusCode,new[] {HttpStatusCode.Created,HttpStatusCode.OK});
        var answer=await accepted.Content.ReadFromJsonAsync<JsonElement>();
        var id=answer.GetProperty("id").GetString();
        using var image=await app.Send(client,HttpMethod.Get,$"/receipts/{id}/image",token:"checker");
        Assert.Equal(HttpStatusCode.OK,image.StatusCode);
        Assert.Equal("image/png",image.Content.Headers.ContentType!.MediaType);
        var processes=app.Services.GetRequiredService<Olympiad.Workflows.Application.IProcessStore>();
        var operation=accepted.Headers.GetValues("Operation-Id").Single();
        var deadline=DateTimeOffset.UtcNow.AddSeconds(15);
        while((await processes.FindAsync(operation,"observer",default))!.Status!=Olympiad.Workflows.Domain.ProcessStatus.Completed && DateTimeOffset.UtcNow<deadline) await Task.Delay(50);
        Assert.Null((await processes.FindAsync(operation,"observer",default))!.Invocation);
        var policy=app.Services.GetRequiredService<Olympiad.Workflows.Infrastructure.HttpWorkflowOptions>();
        Assert.InRange(policy.ClassifyError(new IntakeException(IntakeError.ValidationError,"Invalid")).Status,400,499);
        foreach(var failure in new Exception[] {new JsonException(),new BadHttpRequestException("Invalid")})
            Assert.Equal(422,policy.ClassifyError(failure).Status);
        foreach(var failure in new Exception[] {new OperationCanceledException(),new IOException()})
            Assert.InRange(policy.ClassifyError(failure).Status,500,599);
    }
    [Fact]
    public async Task DurableHttpSubmissionWaitsForCheckingCheckpointAndKeepsItsIdentity()
    {
        await using var app = new ApiFixture(workflows: true); using var client = app.CreateClient();
        using var opened = await Olympiad.Testing.DurableHttp.Settled(() => app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 },key:"saved-opening"));
        Assert.Equal(HttpStatusCode.OK, opened.StatusCode);
        var body = app.Blank();
        using var accepted = await Olympiad.Testing.DurableHttp.Settled(() => app.Send(client, HttpMethod.Post, "/receipts", body, "observer", "saved-answer"));
        Assert.Contains(accepted.StatusCode, new[] {HttpStatusCode.Created,HttpStatusCode.OK});
        var answer = await accepted.Content.ReadFromJsonAsync<JsonElement>();
        var operation = accepted.Headers.GetValues("Operation-Id").Single();
        Assert.Equal("AwaitingCheckpoint", accepted.Headers.GetValues("Operation-Status").Single());
        var processes = app.Services.GetRequiredService<Olympiad.Workflows.Application.IProcessStore>();
        Assert.NotNull((await processes.FindAsync(operation, "observer", default))!.Invocation);
        await processes.ConfirmAsync("ReviewRegistered", answer.GetProperty("id").GetString()!, default);
        Assert.Null((await processes.FindAsync(operation, "observer", default))!.Invocation);
        using var replay = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", "saved-answer");
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        Assert.Equal(answer.ToString(), (await replay.Content.ReadFromJsonAsync<JsonElement>()).ToString());
        using var status = await app.Send(client, HttpMethod.Get, "/operations/" + operation, token: "observer");
        Assert.Equal("Completed", (await status.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("status").GetString());
    }
    [Fact]
    public async Task BackgroundDeliveryRecoversFromTransportFailureWithoutLosingAcceptedAnswer()
    {
        await using var app = new ApiFixture(); app.Backend.EventsAvailable = false;
        using var client = app.CreateClient();
        await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        using var accepted = await app.Send(client, HttpMethod.Post, "/receipts", app.Blank());
        Assert.Equal(HttpStatusCode.Created, accepted.StatusCode);
        var answer = await accepted.Content.ReadFromJsonAsync<JsonElement>();
        var attempted = await app.Backend.FirstEvent.Task.WaitAsync(TimeSpan.FromSeconds(10));
        app.Backend.EventsAvailable = true;
        var delivered = await app.Backend.DeliveredEvent.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(attempted.GetProperty("eventId").GetString(), delivered.GetProperty("eventId").GetString());
        Assert.Equal(answer.GetProperty("id").GetString(), delivered.GetProperty("data").GetProperty("receiptId").GetString());
    }

    [Fact]
    public async Task StoppingHttpApplicationDuringSendPreservesClaimedEventUntilLeaseExpires()
    {
        await using var app = new ApiFixture(); app.Backend.BlockEvents = true;
        using var client = app.CreateClient();
        await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        using var accepted = await app.Send(client, HttpMethod.Post, "/receipts", app.Blank());
        Assert.Equal(HttpStatusCode.Created, accepted.StatusCode);
        var attempted = await app.Backend.FirstEvent.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await app.StopHostAsync();
        var now = DateTimeOffset.UtcNow;
        Assert.Null(await app.Database.ExecuteAsync((tx, ct) => tx.Outbox.ClaimAsync("replacement", now.AddSeconds(10), now.AddSeconds(40), ct), default));
        var recovered = await app.Database.ExecuteAsync((tx, ct) => tx.Outbox.ClaimAsync("replacement", now.AddSeconds(31), now.AddSeconds(61), ct), default);
        Assert.Equal(attempted.GetProperty("eventId").GetString(), recovered!.Event.EventId);
        Assert.False(app.Backend.DeliveredEvent.Task.IsCompleted);
    }

    [Fact]
    public async Task AcceptedAnswerCanBeReadReplayedAndIncludedInCumulativeClosure()
    {
        await using var app = new ApiFixture(); using var client = app.CreateClient();
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 })).StatusCode);
        var body = app.Blank();
        using var accepted = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", "accept-once");
        Assert.Equal(HttpStatusCode.Created, accepted.StatusCode);
        var answer = await accepted.Content.ReadFromJsonAsync<JsonElement>(); var id = answer.GetProperty("id").GetString();
        Assert.Equal("task", answer.GetProperty("taskId").GetString());
        Assert.Equal("protected://answer", answer.GetProperty("imageRef").GetString());
        using var read = await app.Send(client, HttpMethod.Get, $"/receipts/{id}", token: "checker");
        Assert.Equal(answer.ToString(), (await read.Content.ReadFromJsonAsync<JsonElement>()).ToString());
        using var replay = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", "accept-once");
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        Assert.Equal(answer.ToString(), (await replay.Content.ReadFromJsonAsync<JsonElement>()).ToString());
        await Error(await app.Send(client, HttpMethod.Post, "/receipts", body), 409, "BLANK_ALREADY_ACCEPTED");
        await Error(await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(legible: false), "observer", "accept-once"), 409, "IDEMPOTENCY_KEY_REUSED");
        using var session = await app.Send(client, HttpMethod.Get, "/intake-sessions/game");
        Assert.Single((await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("receiptIds").EnumerateArray());
        app.Backend.Deadline = DateTimeOffset.UtcNow.AddMinutes(-1); app.Backend.Version = 2;
        using var close = await app.Send(client, HttpMethod.Post, "/intake-sessions/game/close", new { admissionVersion = 2 });
        Assert.Equal(HttpStatusCode.OK, close.StatusCode);
        Assert.Equal(id, (await close.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("receiptIds")[0].GetString());
        await Error(await app.Send(client, HttpMethod.Post, "/receipts", body), 409, "INTAKE_CLOSED");
        app.Backend.Version = 3; app.Backend.Late = true;
        Assert.Equal(HttpStatusCode.OK, (await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 3 })).StatusCode);
        await Error(await app.Send(client, HttpMethod.Post, "/intake-sessions/game/close", new { admissionVersion = 3 }), 409, "LATE_ADMISSION_ACTIVE");
    }

    [Theory]
    [InlineData(null, 401, "UNAUTHENTICATED")]
    [InlineData("inactive", 401, "UNAUTHENTICATED")]
    [InlineData("checker", 403, "FORBIDDEN")]
    [InlineData("organizer", 403, "FORBIDDEN")]
    public async Task UploadRequiresAuthenticatedObserver(string? token, int status, string code)
    {
        await using var app = new ApiFixture(); using var client = app.CreateClient();
        await Error(await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(), token), status, code);
    }

    [Theory]
    [InlineData("admin")]
    [InlineData("multi")]
    public async Task AdministratorAndCombinedRolesCanSubmit(string role)
    {
        await using var app = new ApiFixture(); using var client = app.CreateClient();
        await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        Assert.Equal(HttpStatusCode.Created, (await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(), role)).StatusCode);
    }

    [Theory]
    [InlineData("null")]
    [InlineData("{")]
    [InlineData("{}")]
    [InlineData("{\"admissionVersion\":1,\"unknown\":true}")]
    [InlineData("{\"admissionVersion\":\"one\"}")]
    [InlineData("{\"admissionVersion\":0}")]
    public async Task InvalidSessionRequestsReturnContractError(string json)
    {
        await using var app = new ApiFixture(); using var client = app.CreateClient();
        await Error(await app.SendRaw(client, "/intake-sessions/game", json), 422, "VALIDATION_ERROR");
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("too-long")]
    public async Task MutationRequiresBoundedIdempotencyKey(string? key)
    {
        await using var app = new ApiFixture(); using var client = app.CreateClient();
        await Error(await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 }, key: key == "too-long" ? new string('x', 201) : key), 422, "VALIDATION_ERROR");
    }

    [Theory]
    [InlineData("null-fields", "VALIDATION_ERROR")]
    [InlineData("base64", "INVALID_IMAGE")]
    [InlineData("empty", "INVALID_IMAGE")]
    [InlineData("format", "VALIDATION_ERROR")]
    [InlineData("unconfirmed", "LEGIBILITY_NOT_CONFIRMED")]
    [InlineData("mismatch", "QR_MISMATCH")]
    [InlineData("forged", "INVALID_QR")]
    public async Task RejectedPhotographDoesNotCreateAcceptedAnswer(string kind, string code)
    {
        await using var app = new ApiFixture(); using var client = app.CreateClient();
        await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        object body = kind switch
        {
            "null-fields" => new { qrToken = (string?)null, imageBase64 = "", imageMediaType = "image/png", legibilityConfirmed = true },
            "base64" => new { qrToken = "registered", imageBase64 = "not-base64!", imageMediaType = "image/png", legibilityConfirmed = true },
            "empty" => new { qrToken = "registered", imageBase64 = "", imageMediaType = "image/png", legibilityConfirmed = true },
            "format" => app.Blank(mediaType: "image/gif"),
            "unconfirmed" => app.Blank(legible: false),
            "mismatch" => app.Blank(token: "other"),
            "forged" => app.Blank(token: "unknown", photographedToken: "unknown"),
            _ => throw new ArgumentOutOfRangeException(nameof(kind))
        };
        await Error(await app.Send(client, HttpMethod.Post, "/receipts", body), 422, code);
        using var session = await app.Send(client, HttpMethod.Get, "/intake-sessions/game");
        Assert.Empty((await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("receiptIds").EnumerateArray());
    }

    [Fact]
    public async Task MissingResourcesAndUnknownRoutesHaveNoSuccessfulResponse()
    {
        await using var app = new ApiFixture(); using var client = app.CreateClient();
        await Error(await app.Send(client, HttpMethod.Get, "/receipts/missing"), 404, "NOT_FOUND");
        await Error(await app.Send(client, HttpMethod.Get, "/intake-sessions/missing"), 404, "NOT_FOUND");
        await Error(await app.Send(client, HttpMethod.Post, "/intake-sessions/game/close", new { admissionVersion = 1 }), 404, "NOT_FOUND");
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/not-an-endpoint")).StatusCode);
    }

    public static IEnumerable<object[]> DomainErrors() => new[]
    {
        (IntakeError.ValidationError,422,"VALIDATION_ERROR"), (IntakeError.InvalidImage,422,"INVALID_IMAGE"),
        (IntakeError.QrUnreadable,422,"QR_UNREADABLE"), (IntakeError.QrMismatch,422,"QR_MISMATCH"),
        (IntakeError.InvalidQr,422,"INVALID_QR"), (IntakeError.LegibilityNotConfirmed,422,"LEGIBILITY_NOT_CONFIRMED"),
        (IntakeError.BlankAlreadyAccepted,409,"BLANK_ALREADY_ACCEPTED"), (IntakeError.IntakeClosed,409,"INTAKE_CLOSED"),
        (IntakeError.TeamNotAdmitted,409,"TEAM_NOT_ADMITTED"), (IntakeError.IdempotencyKeyReused,409,"IDEMPOTENCY_KEY_REUSED"),
        (IntakeError.AdmissionVersionMismatch,409,"ADMISSION_VERSION_MISMATCH"), (IntakeError.DeadlineNotReached,409,"DEADLINE_NOT_REACHED"),
        (IntakeError.LateAdmissionActive,409,"LATE_ADMISSION_ACTIVE"), (IntakeError.NotFound,404,"NOT_FOUND"),
        (IntakeError.StorageUnavailable,503,"STORAGE_UNAVAILABLE"), (IntakeError.DependencyUnavailable,503,"DEPENDENCY_UNAVAILABLE"),
        (IntakeError.IntakeBusy,503,"INTAKE_BUSY")
    }.Select(x => new object[] { x.Item1, x.Item2, x.Item3 });

    [Theory, MemberData(nameof(DomainErrors))]
    public async Task DomainFailuresAreMappedAtHttpBoundary(IntakeError error, int status, string code)
    {
        await using var app = new ApiFixture(); app.Backend.Failure = new IntakeException(error, "Expected rejection");
        using var client = app.CreateClient();
        await Error(await app.Send(client, HttpMethod.Get, "/intake-sessions/game"), status, code);
    }

    [Theory]
    [InlineData("timeout", 503, "DEPENDENCY_UNAVAILABLE")]
    [InlineData("request", 422, "VALIDATION_ERROR")]
    [InlineData("storage", 503, "STORAGE_UNAVAILABLE")]
    [InlineData("unexpected", 500, "INTERNAL_ERROR")]
    public async Task InfrastructureFailuresDoNotLeakPrivateDetails(string kind, int status, string code)
    {
        await using var app = new ApiFixture(); app.Backend.Failure = kind switch
        {
            "timeout" => new OperationCanceledException("private dependency details"),
            "request" => new BadHttpRequestException("private request details"),
            "storage" => new TimeoutException("private storage details"),
            _ => new InvalidOperationException("private database details")
        };
        using var client = app.CreateClient(); using var response = await app.Send(client, HttpMethod.Get, "/intake-sessions/game");
        var text = await response.Content.ReadAsStringAsync(); Assert.DoesNotContain("private", text);
        await Error(response, status, code);
    }

    [Fact]
    public async Task JournalAndPreviewValidateTheGameAndRevalidateOnlyAfterAuthorization()
    {
        await using var app = new ApiFixture(workflows: true);
        using var client = app.CreateClient();
        using var opened = await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 }));
        Assert.Equal(HttpStatusCode.OK, opened.StatusCode);
        using var preview = await app.Send(client, HttpMethod.Post, "/receipts/preview",
            new { gameId = "game", qrToken = "registered" }, "observer", key: null);
        Assert.Equal(HttpStatusCode.OK, preview.StatusCode);
        Assert.False(preview.Headers.Contains("Operation-Id"));
        Assert.Equal("blank", (await preview.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("blankId").GetString());
        await Error(await app.Send(client, HttpMethod.Post, "/receipts/preview",
            new { gameId = "other", qrToken = "registered" }, "observer"), 422, "INVALID_QR");
        await Error(await app.Send(client, HttpMethod.Get, "/receipts?gameId=game&limit=101", token: "observer"),
            422, "VALIDATION_ERROR");

        const string path = "/receipts?gameId=game&teamId=team&taskId=task&blankId=blank&limit=1";
        using var empty = await app.Send(client, HttpMethod.Get, path, token: "observer");
        Assert.Empty((await empty.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("items").EnumerateArray());

        var body = app.Blank();
        const string key = "journal-filter";
        using var queued = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", key);
        Assert.Equal(HttpStatusCode.Accepted, queued.StatusCode);
        var operation = queued.Headers.GetValues("Operation-Id").Single();
        using var accepted = await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Post, "/receipts", body, "observer", key));
        Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        Assert.Equal(operation, accepted.Headers.GetValues("Operation-Id").Single());
        var id = (await accepted.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString();
        using var replay = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", key);
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        Assert.Equal(id, (await replay.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString());

        using var updated = await Validate("observer", empty.Headers.ETag!.Tag);
        Assert.Equal(HttpStatusCode.OK, updated.StatusCode);
        Assert.True(updated.Headers.CacheControl!.Private && updated.Headers.CacheControl.NoCache);
        var item = Assert.Single((await updated.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("items").EnumerateArray());
        Assert.Equal(id, item.GetProperty("id").GetString());
        Assert.False(item.TryGetProperty("imageRef", out _));
        using var unchanged = await Validate("observer", updated.Headers.ETag!.Tag);
        Assert.Equal(HttpStatusCode.NotModified, unchanged.StatusCode);
        using var forbidden = await Validate("checker", updated.Headers.ETag.Tag);
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        using var otherGame = await app.Send(client, HttpMethod.Get, "/receipts?gameId=other", token: "observer");
        Assert.Empty((await otherGame.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("items").EnumerateArray());
        await Error(await app.Send(client, HttpMethod.Post, "/receipts/preview",
            new { gameId = "game", qrToken = "registered" }, "observer"), 409, "BLANK_ALREADY_ACCEPTED");

        async Task<HttpResponseMessage> Validate(string token, string tag)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, path);
            request.Headers.Authorization = new("Bearer", token);
            request.Headers.IfNoneMatch.Add(new(tag));
            return await client.SendAsync(request);
        }
    }

    [Fact]
    public async Task RetakePreservesBothImagesAndWaitsForAcknowledgementAcrossTemporaryOutage()
    {
        await using var app = new ApiFixture(workflows: true, production: true);
        using var client = app.CreateClient();
        using var opened = await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 }, key: "retake-open"));
        Assert.Equal(HttpStatusCode.OK, opened.StatusCode);
        using var accepted = await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Post, "/receipts", app.Blank(), "observer", "retake-seed"));
        Assert.Contains(accepted.StatusCode, new[] { HttpStatusCode.Created, HttpStatusCode.OK });
        var receipt = await accepted.Content.ReadFromJsonAsync<JsonElement>();
        var id = receipt.GetProperty("id").GetString()!;
        var path = $"/receipts/{id}/retakes";
        app.Backend.RetakeReceipt = id;
        using var warmed = await app.Send(client, HttpMethod.Get, $"/receipts/{id}/image", token: "checker");
        Assert.Equal(HttpStatusCode.OK, warmed.StatusCode);
        Assert.True(warmed.Headers.CacheControl?.NoStore);

        object Payload(string expected = "registered", string actual = "registered", bool legible = true, string request = "request")
        {
            var scanned = JsonSerializer.SerializeToElement(app.Blank(expected, actual, "image/png", legible, pixels: 310));
            return new { checkId = "check", retakeId = request, qrToken = expected,
                imageBase64 = scanned.GetProperty("imageBase64").GetString(), imageMediaType = "image/png", legibilityConfirmed = legible };
        }

        await Error(await app.Send(client, HttpMethod.Post, path, Payload(), "checker"), 403, "FORBIDDEN");
        await Error(await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Post, path, Payload(legible: false), "observer", "unclear")), 422, "LEGIBILITY_NOT_CONFIRMED");
        await Error(await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Post, path, Payload(actual: "different"), "observer", "wrong-qr")), 422, "QR_MISMATCH");
        await Error(await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Post, path, Payload(request: "wrong"), "observer", "wrong-ticket")), 404, "NOT_FOUND");
        app.Backend.Deadline = DateTimeOffset.UtcNow.AddMinutes(-1);
        await Error(await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Post, path, Payload(), "observer", "not-approved")), 409, "RETAKE_APPROVAL_REQUIRED");

        app.Backend.RetakeApproved = true;
        app.Backend.RetakeDeliveryAvailable = false;
        var upload = Payload();
        using var submitted = await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Post, path, upload, "observer", "same-retake"));
        Assert.Equal(HttpStatusCode.OK, submitted.StatusCode);
        Assert.Equal("AwaitingCheckpoint", submitted.Headers.GetValues("Operation-Status").Single());
        var operation = submitted.Headers.GetValues("Operation-Location").Single();
        using var scoped = await app.Send(client, HttpMethod.Get, operation + "?gameId=game", token: "observer");
        Assert.Equal(HttpStatusCode.OK, scoped.StatusCode);
        Assert.Equal("true", scoped.Headers.GetValues("Operation-Game-Verified").Single());
        using var differentGame = await app.Send(client, HttpMethod.Get, operation + "?gameId=another-game", token: "observer");
        Assert.Equal(HttpStatusCode.NotFound, differentGame.StatusCode);
        var result = await submitted.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(2, result.GetProperty("imageVersion").GetInt32());
        Assert.Equal(receipt.GetProperty("acceptedAt").GetString(), result.GetProperty("acceptedAt").GetString());
        var attempted = await app.Backend.FirstRetakeDelivery.Task.WaitAsync(TimeSpan.FromSeconds(12));
        app.Backend.RetakeDeliveryAvailable = true;
        var delivered = await app.Backend.ConfirmedRetakeDelivery.Task.WaitAsync(TimeSpan.FromSeconds(15));
        Assert.Equal(attempted, delivered);

        using var replay = await app.Send(client, HttpMethod.Post, path, upload, "observer", "same-retake");
        Assert.Equal(result.ToString(), (await replay.Content.ReadFromJsonAsync<JsonElement>()).ToString());
        await Error(await Olympiad.Testing.DurableHttp.Settled(() =>
            app.Send(client, HttpMethod.Post, path, upload, "observer", "duplicate-competitor")), 409, "RETAKE_CONFLICT");
        using var initial = await app.Send(client, HttpMethod.Get, $"/receipts/{id}/image/versions/1", token: "checker");
        using var replacement = await app.Send(client, HttpMethod.Get, $"/receipts/{id}/image/versions/2", token: "checker");
        Assert.Equal(HttpStatusCode.OK, initial.StatusCode);
        Assert.Equal(HttpStatusCode.OK, replacement.StatusCode);
        using var current = await app.Send(client, HttpMethod.Get, $"/receipts/{id}/image", token: "checker");
        Assert.Equal(await replacement.Content.ReadAsByteArrayAsync(), await current.Content.ReadAsByteArrayAsync());
        Assert.Equal(await warmed.Content.ReadAsByteArrayAsync(), await initial.Content.ReadAsByteArrayAsync());
        Assert.NotEqual(await initial.Content.ReadAsByteArrayAsync(), await replacement.Content.ReadAsByteArrayAsync());
        await Error(await app.Send(client, HttpMethod.Get, $"/receipts/{id}/image/versions/3", token: "checker"), 404, "NOT_FOUND");
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CancellationAndReplacementHaveOneDurableWinner(bool cancelFirst)
    {
        await using var app = new ApiFixture(production: true);
        using var client = app.CreateClient();
        using var opened = await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        using var accepted = await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(), "observer");
        Assert.Equal(HttpStatusCode.Created, accepted.StatusCode);
        var id = (await accepted.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        app.Backend.RetakeReceipt = id;
        app.Backend.RetakeApproved = true;
        var scanned = JsonSerializer.SerializeToElement(app.Blank(pixels: 310));
        var upload = new { checkId = "check", retakeId = "request", qrToken = "registered",
            imageBase64 = scanned.GetProperty("imageBase64").GetString(), imageMediaType = "image/png", legibilityConfirmed = true };
        var request = new { retakeId = "request", receiptId = id, gameId = "game", blankId = "blank", imageVersion = 1 };
        Task<HttpResponseMessage> Cancel() => app.Send(client, HttpMethod.Post, "/integrations/retake-cancellations", request, "integration");
        Task<HttpResponseMessage> Upload() => app.Send(client, HttpMethod.Post, $"/receipts/{id}/retakes", upload, "observer");
        await Error(await app.Send(client, HttpMethod.Post, "/integrations/retake-cancellations", request, "observer"), 403, "FORBIDDEN");
        if (cancelFirst)
        {
            using var cancelled = await Cancel();
            Assert.Equal(HttpStatusCode.OK, cancelled.StatusCode);
            Assert.True((await cancelled.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("cancelled").GetBoolean());
            await Error(await Upload(), 409, "RETAKE_CONFLICT");
        }
        else
        {
            using var uploaded = await Upload();
            Assert.Equal(HttpStatusCode.OK, uploaded.StatusCode);
        }
        using var replay = await Cancel();
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        Assert.Equal(cancelFirst, (await replay.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("cancelled").GetBoolean());
        using var replacement = await app.Send(client, HttpMethod.Get, $"/receipts/{id}/image/versions/2", token: "checker");
        Assert.Equal(cancelFirst ? HttpStatusCode.NotFound : HttpStatusCode.OK, replacement.StatusCode);
    }

    [Fact]
    public async Task RetakePreviewVerifiesOriginalBlankApprovalAndCurrentImageVersion()
    {
        await using var app = new ApiFixture();
        using var client = app.CreateClient();
        using var opened = await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        Assert.Equal(HttpStatusCode.OK, opened.StatusCode);
        using var accepted = await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(), "observer");
        Assert.Equal(HttpStatusCode.Created, accepted.StatusCode);
        var id = (await accepted.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        app.Backend.RetakeReceipt = id;

        object Preview(string qrToken = "registered", string gameId = "game", string retakeId = "request") =>
            new { gameId, qrToken, retake = new { receiptId = id, checkId = "check", retakeId } };
        Task<HttpResponseMessage> Call(object payload) =>
            app.Send(client, HttpMethod.Post, "/receipts/preview", payload, "observer");

        using var valid = await Call(Preview());
        Assert.Equal(HttpStatusCode.OK, valid.StatusCode);
        Assert.Equal("blank", (await valid.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("blankId").GetString());
        await Error(await Call(Preview(qrToken: "other-blank")), 422, "QR_MISMATCH");
        await Error(await Call(Preview(gameId: "another-game")), 422, "INVALID_QR");
        await Error(await Call(Preview(retakeId: "old-request")), 404, "NOT_FOUND");
        app.Backend.Deadline = DateTimeOffset.UtcNow.AddMinutes(-1);
        await Error(await Call(Preview()), 409, "RETAKE_APPROVAL_REQUIRED");
        app.Backend.RetakeApproved = true;
        using var approved = await Call(Preview());
        Assert.Equal(HttpStatusCode.OK, approved.StatusCode);
        app.Backend.RetakeVersion = 2; // The original local image is still version 1.
        await Error(await Call(Preview()), 409, "RETAKE_CONFLICT");
        app.Backend.RetakeVersion = 1;
        app.Backend.GameStatus = "published";
        await Error(await Call(Preview()), 409, "RETAKE_CONFLICT");
    }

    [Fact]
    public async Task RetakeChecksLiveAuthorizationAgainAfterStoringTheImage()
    {
        await using var app = new ApiFixture(production: true);
        using var client = app.CreateClient();
        using var opened = await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        Assert.Equal(HttpStatusCode.OK, opened.StatusCode);
        using var accepted = await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(), "observer");
        Assert.Equal(HttpStatusCode.Created, accepted.StatusCode);
        var id = (await accepted.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        app.Backend.RetakeReceipt = id;
        app.Backend.InvalidateRetakeAfterAuthorization = true;
        var scanned = JsonSerializer.SerializeToElement(app.Blank(pixels: 310));
        var upload = new { checkId = "check", retakeId = "request", qrToken = "registered",
            imageBase64 = scanned.GetProperty("imageBase64").GetString(), imageMediaType = "image/png", legibilityConfirmed = true };
        var path = $"/receipts/{id}/retakes";
        await Error(await app.Send(client, HttpMethod.Post, path, upload, "observer"), 404, "NOT_FOUND");
        using var original = await app.Send(client, HttpMethod.Get, $"/receipts/{id}/image/versions/1", token: "checker");
        Assert.Equal(HttpStatusCode.OK, original.StatusCode);
        await Error(await app.Send(client, HttpMethod.Get, $"/receipts/{id}/image/versions/2", token: "checker"), 404, "NOT_FOUND");
        Assert.False(app.Backend.FirstRetakeDelivery.Task.IsCompleted);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RetakeConcurrentRequestCannotReplaceAnAlreadyCommittedImage(bool sameKey)
    {
        await using var app = new ApiFixture(production: true);
        using var client = app.CreateClient();
        using var opened = await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        Assert.Equal(HttpStatusCode.OK, opened.StatusCode);
        using var accepted = await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(), "observer");
        Assert.Equal(HttpStatusCode.Created, accepted.StatusCode);
        var id = (await accepted.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        app.Backend.RetakeReceipt = id;
        app.Backend.PauseFirstRetakeAuthorization = true;
        var photo = JsonSerializer.SerializeToElement(app.Blank(pixels: 310));
        var upload = new { checkId = "check", retakeId = "request", qrToken = "registered",
            imageBase64 = photo.GetProperty("imageBase64").GetString(), imageMediaType = "image/png", legibilityConfirmed = true };
        var path = $"/receipts/{id}/retakes";
        var delayed = app.Send(client, HttpMethod.Post, path, upload, "observer", "first");
        try
        {
            await app.Backend.RetakeAuthorizationPaused.Task.WaitAsync(TimeSpan.FromSeconds(10));
            using var winner = await app.Send(client, HttpMethod.Post, path, upload, "observer", sameKey ? "first" : "second");
            Assert.Equal(HttpStatusCode.OK, winner.StatusCode);
            var result = await winner.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(2, result.GetProperty("imageVersion").GetInt32());

            // Intake has committed while the other worker still waits for its first ticket read.
            // Even if Review has not received the event yet, preview must reject the spent version.
            await Error(await app.Send(client, HttpMethod.Post, "/receipts/preview",
                new { gameId = "game", qrToken = "registered", retake = new { receiptId = id, checkId = "check", retakeId = "request" } },
                "observer"), 409, "RETAKE_CONFLICT");
            app.Backend.RetakeAvailable = false;
            app.Backend.ReleaseRetakeAuthorization.TrySetResult();
            using var other = await delayed.WaitAsync(TimeSpan.FromSeconds(10));
            if (sameKey)
            {
                Assert.Equal(HttpStatusCode.OK, other.StatusCode);
                Assert.Equal(result.ToString(), (await other.Content.ReadFromJsonAsync<JsonElement>()).ToString());
            }
            else
                await Error(other, 404, "NOT_FOUND");
            await Error(await app.Send(client, HttpMethod.Get, $"/receipts/{id}/image/versions/3", token: "checker"), 404, "NOT_FOUND");
        }
        finally
        {
            app.Backend.ReleaseRetakeAuthorization.TrySetResult();
            using var completed = await delayed.WaitAsync(TimeSpan.FromSeconds(10));
        }
    }

    private static async Task Error(HttpResponseMessage response, int status, string code)
    {
        using (response) { Assert.Equal(status, (int)response.StatusCode); Assert.Equal(code, (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString()); }
    }

    private sealed class ApiFixture : IAsyncDisposable
    {
        private readonly string directory = Path.Combine(Path.GetTempPath(), "olympiad-http-" + Guid.NewGuid());
        private readonly WebApplicationFactory<Program> factory;
        private bool stopped;
        public PostgresDatabase Database { get; }
        public Dependencies Backend { get; } = new();
        public IServiceProvider Services => factory.Services;
        public ApiFixture(bool workflows = false, bool production = false, IImageQrDecoder? decoder = null)
        {
            Directory.CreateDirectory(directory);
            Database = new PostgresDatabase(TestDatabase.For(Path.Combine(directory, "intake.db")));
            factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
            {
                builder.UseEnvironment(production?"Production":"Testing");
                builder.UseSetting("Workflows:Enabled", workflows.ToString());
                if(production)
                {
                    builder.UseSetting("S3:Endpoint",Environment.GetEnvironmentVariable("TEST_S3_ENDPOINT"));
                    builder.UseSetting("S3:Region","us-east-1");
                    builder.UseSetting("S3:AccessKey",Environment.GetEnvironmentVariable("TEST_S3_ACCESS_KEY"));
                    builder.UseSetting("S3:SecretKey",Environment.GetEnvironmentVariable("TEST_S3_SECRET_KEY"));
                }
                builder.UseSetting("Storage:ConnectionString", TestDatabase.For(Path.Combine(directory, "intake.db")));
                builder.ConfigureServices(services =>
                {
                    services.RemoveAll<PostgresDatabase>();
                    services.AddSingleton(Database);
                    if (decoder is not null) services.AddSingleton(decoder);
                    foreach (var name in new[] { "Games", "Teams", "Materials", "Identity", "Images", "Events", "Review" })
                        services.AddKeyedSingleton<HttpClient>(name, (_, _) => new HttpClient(Backend, disposeHandler: false) { BaseAddress = new Uri("https://dependencies.example/") });
                    services.AddSingleton<IIdentityProvider>(provider => new FaultInjectingIdentity(
                        new HttpIdentityProvider(provider.GetRequiredKeyedService<HttpClient>("Identity")), Backend));
                });
            });
        }
        public HttpClient CreateClient() => factory.CreateClient();
        public object Blank(string token = "registered", string photographedToken = "registered", string mediaType = "image/png", bool legible = true, int pixels = 240)
        {
            var matrix = new QRCodeWriter().encode(photographedToken, BarcodeFormat.QR_CODE, pixels, pixels);
            using var bitmap = new SKBitmap(matrix.Width, matrix.Height);
            for (var y = 0; y < matrix.Height; y++) for (var x = 0; x < matrix.Width; x++) bitmap.SetPixel(x, y, matrix[x,y] ? SKColors.Black : SKColors.White);
            using var image = bitmap.Encode(SKEncodedImageFormat.Png, 100);
            return new { qrToken = token, imageBase64 = Convert.ToBase64String(image.ToArray()), imageMediaType = mediaType, legibilityConfirmed = legible };
        }
        public async Task<HttpResponseMessage> Send(HttpClient client, HttpMethod method, string path, object? body = null, string? token = "admin", string? key = "unique")
        {
            using var request = new HttpRequestMessage(method, path);
            if (token is not null) request.Headers.Authorization = new("Bearer", token);
            if (key is not null) request.Headers.Add("Idempotency-Key", key == "unique" ? Guid.NewGuid().ToString() : key);
            if (body is not null) request.Content = JsonContent.Create(body);
            return await client.SendAsync(request);
        }
        public async Task<HttpResponseMessage> SendRaw(HttpClient client, string path, string json)
        {
            using var request = new HttpRequestMessage(HttpMethod.Put, path) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
            request.Headers.Authorization = new("Bearer", "admin"); request.Headers.Add("Idempotency-Key", Guid.NewGuid().ToString());
            return await client.SendAsync(request);
        }
        public async ValueTask StopHostAsync() { if (!stopped) { await factory.DisposeAsync(); stopped = true; } }
        public async ValueTask DisposeAsync() { await StopHostAsync(); Backend.Dispose(); Directory.Delete(directory, true); }
    }

    private sealed class BlockingQrDecoder : IImageQrDecoder, IDisposable
    {
        private readonly SkiaQrDecoder inner = new();
        public TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public ManualResetEventSlim Release { get; } = new();
        public string Decode(ReadOnlyMemory<byte> image, string mediaType)
        {
            Entered.TrySetResult();
            if (!Release.Wait(TimeSpan.FromSeconds(10))) throw new TimeoutException("The test did not release recognition.");
            return inner.Decode(image, mediaType);
        }
        public void Dispose() => Release.Dispose();
    }

    private sealed class FaultInjectingIdentity(IIdentityProvider inner, Dependencies dependencies) : IIdentityProvider
    {
        public Task<Actor?> IntrospectAsync(string token, CancellationToken ct) => dependencies.Failure is { } error ? throw error : inner.IntrospectAsync(token, ct);
    }
    private sealed class Dependencies : HttpMessageHandler
    {
        public Exception? Failure { get; set; }
        public DateTimeOffset Deadline { get; set; } = DateTimeOffset.UtcNow.AddHours(1);
        public string GameStatus { get; set; } = "running";
        public int Version { get; set; } = 1;
        public bool Late { get; set; }
        public bool EventsAvailable { get; set; } = true;
        public bool BlockEvents { get; set; }
        public string? RetakeReceipt { get; set; }
        public bool RetakeApproved { get; set; }
        public int RetakeVersion { get; set; } = 1;
        public bool InvalidateRetakeAfterAuthorization { get; set; }
        public bool RetakeAvailable { get; set; } = true;
        public bool PauseFirstRetakeAuthorization { get; set; }
        private int retakeAuthorizationCalls;
        public TaskCompletionSource RetakeAuthorizationPaused { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseRetakeAuthorization { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool RetakeDeliveryAvailable { get; set; } = true;
        public TaskCompletionSource<string> FirstRetakeDelivery { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<string> ConfirmedRetakeDelivery { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource<JsonElement> FirstEvent { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<JsonElement> DeliveredEvent { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath;
            var body = request.Content is null ? default : await request.Content.ReadFromJsonAsync<JsonElement>(ct);
            if (path.StartsWith("/integrations/retakes/", StringComparison.Ordinal))
            {
                if (PauseFirstRetakeAuthorization && Interlocked.Increment(ref retakeAuthorizationCalls) == 1)
                {
                    RetakeAuthorizationPaused.TrySetResult();
                    await ReleaseRetakeAuthorization.Task.WaitAsync(ct);
                }
                if (!RetakeAvailable || !path.EndsWith("/request", StringComparison.Ordinal))
                    return new(HttpStatusCode.NotFound);
                if (InvalidateRetakeAfterAuthorization) RetakeAvailable = false;
                return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { id = "request", checkId = "check",
                    receiptId = RetakeReceipt, blankId = "blank", gameId = "game", imageVersion = RetakeVersion,
                    requiresApproval = false, approved = RetakeApproved }) };
            }
            if (path == "/integrations/retake-images")
            {
                var available = RetakeDeliveryAvailable;
                var eventId = body.GetProperty("eventId").GetString()!;
                FirstRetakeDelivery.TrySetResult(eventId);
                if (!available) return new(HttpStatusCode.ServiceUnavailable);
                ConfirmedRetakeDelivery.TrySetResult(eventId);
                var data = body.GetProperty("data");
                return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { id = data.GetProperty("retakeId").GetString(),
                    receiptId = data.GetProperty("receiptId").GetString(), imageVersion = data.GetProperty("imageVersion").GetInt32() }) };
            }
            if(path=="/integrations/receipts")
            {
                var data=body.GetProperty("data");
                var reply=new HttpResponseMessage(HttpStatusCode.Created) {Content=JsonContent.Create(new {id="check",receiptId=data.GetProperty("receiptId").GetString(),blankId=data.GetProperty("blankId").GetString(),taskId=data.GetProperty("taskId").GetString(),gameId=data.GetProperty("gameId").GetString()})};
                reply.Headers.Add("Operation-Id",body.GetProperty("operationId").GetString());
                reply.Headers.Add("Process-Version","1"); reply.Headers.Add("Checkpoint","ReviewRegistered");
                return reply;
            }
            if (path == "/events")
            {
                // Capture the failure before waking the test that restores the transport.
                var available = EventsAvailable;
                FirstEvent.TrySetResult(body.Clone());
                if (BlockEvents) await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                if (!available) return new(HttpStatusCode.ServiceUnavailable);
                DeliveredEvent.TrySetResult(body.Clone());
            }
            object result = path switch
            {
                "/auth/introspect" => Identity(body.GetProperty("token").GetString()!),
                "/games/game" => new { id = "game", admissionVersion = Version, status = GameStatus, submissionDeadline = Deadline, lateSubmissionAllowed = Late },
                "/teams/team" => new { id = "team", gameId = "game", admitted = true },
                "/blanks/blank" or "/blank-verifications" => new { id = "blank", gameId = "game", teamId = "team", taskId = "task", taskNumber = "1" },
                "/images" => new { imageRef = "protected://answer" },
                "/events" => new { },
                _ => throw new InvalidOperationException("Unexpected dependency request: " + path)
            };
            if (path == "/blank-verifications" && body.GetProperty("qrToken").GetString() == "other-blank")
                return new(HttpStatusCode.OK) { Content = JsonContent.Create(new
                { id = "other-blank", gameId = "game", teamId = "team", taskId = "task", taskNumber = "1" }) };
            if (path == "/blank-verifications" && body.GetProperty("qrToken").GetString() == "unknown")
                return new(HttpStatusCode.UnprocessableEntity) { Content = JsonContent.Create(new { code = "INVALID_QR" }) };
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(result) };
        }
        private static object Identity(string token) => new { active = token != "inactive", userId = token,
            roles = token == "multi" ? new[] { "checker", "observer" } : new[] { token } };
    }
}
