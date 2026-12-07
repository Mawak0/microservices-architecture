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

/// <summary>Exercises the real HTTP pipeline, use cases, QR reader and SQLite in one instrumented process.</summary>
public sealed class ApiTests
{
    [Fact]
    public async Task BackgroundDeliveryRecoversFromTransportFailureWithoutLosingAcceptedAnswer()
    {
        await using var app = new ApiFixture(); app.Backend.EventsAvailable = false;
        using var client = app.CreateClient();
        await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        using var accepted = await app.Send(client, HttpMethod.Post, "/receipts", app.Blank());
        Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);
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
        Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);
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
        Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);
        var upload = await accepted.Content.ReadFromJsonAsync<JsonElement>();
        var id = upload.GetProperty("id").GetString();
        var answer = await WaitForReceipt(app, client, id!);
        Assert.Equal("task", answer.GetProperty("taskId").GetString());
        Assert.Equal("protected://answer", answer.GetProperty("imageRef").GetString());
        using var read = await app.Send(client, HttpMethod.Get, $"/receipts/{id}", token: "checker");
        Assert.Equal(answer.ToString(), (await read.Content.ReadFromJsonAsync<JsonElement>()).ToString());
        using var replay = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", "accept-once");
        Assert.Equal(HttpStatusCode.Accepted, replay.StatusCode);
        Assert.Equal(upload.ToString(), (await replay.Content.ReadFromJsonAsync<JsonElement>()).ToString());
        await AssertRejectedReceipt(app, client, body, 409, "BLANK_ALREADY_ACCEPTED");
        await Error(await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(legible: false), "observer", "accept-once"), 409, "IDEMPOTENCY_KEY_REUSED");
        using var session = await app.Send(client, HttpMethod.Get, "/intake-sessions/game");
        Assert.Single((await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("receiptIds").EnumerateArray());
        app.Backend.Deadline = DateTimeOffset.UtcNow.AddMinutes(-1); app.Backend.Version = 2;
        using var close = await app.Send(client, HttpMethod.Post, "/intake-sessions/game/close", new { admissionVersion = 2 });
        Assert.Equal(HttpStatusCode.OK, close.StatusCode);
        Assert.Equal(id, (await close.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("receiptIds")[0].GetString());
        await AssertRejectedReceipt(app, client, body, 409, "INTAKE_CLOSED");
        app.Backend.Version = 3; app.Backend.Late = true;
        Assert.Equal(HttpStatusCode.OK, (await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 3 })).StatusCode);
        await Error(await app.Send(client, HttpMethod.Post, "/intake-sessions/game/close", new { admissionVersion = 3 }), 409, "LATE_ADMISSION_ACTIVE");
    }

    [Fact]
    public async Task ReceiptIsReadableAndReplaysBeforeQrRecognitionCompletes()
    {
        await using var app = new ApiFixture();
        app.Backend.BlockDecoder = true;
        using var client = app.CreateClient();
        await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        var body = app.Blank();
        string path;
        try
        {
            using var posted = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", "slow-qr")
                .WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(HttpStatusCode.Accepted, posted.StatusCode);
            path = posted.Headers.Location!.OriginalString;
            var upload = await posted.Content.ReadFromJsonAsync<JsonElement>();
            await app.Backend.DecoderEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            using var get = await app.Send(client, HttpMethod.Get, path, token: "observer");
            Assert.Equal(HttpStatusCode.OK, get.StatusCode);
            Assert.Equal(upload.ToString(), (await get.Content.ReadFromJsonAsync<JsonElement>()).ToString());
            Assert.Equal("pending", upload.GetProperty("status").GetString());
            using var replay = await app.Send(client, HttpMethod.Post, "/receipts", body, "observer", "slow-qr");
            Assert.Equal(posted.Headers.Location, replay.Headers.Location);
            Assert.Equal(upload.ToString(), (await replay.Content.ReadFromJsonAsync<JsonElement>()).ToString());
            await Error(await app.Send(client, HttpMethod.Get, path, token: "multi"), 404, "NOT_FOUND");
            Assert.False(app.Backend.FirstEvent.Task.IsCompleted);
        }
        finally { app.Backend.ReleaseDecoder.TrySetResult(); }
        Assert.Equal("blank", (await WaitForReceipt(app, client, path.Split('/')[^1])).GetProperty("blankId").GetString());
    }

    [Fact]
    public async Task ClosedIntakeRemovesAnAlreadyStoredImageAfterServiceRestart()
    {
        await using var app = new ApiFixture();
        using var client = app.CreateClient();
        await app.Send(client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 });
        app.Backend.CloseAfterImageSave = true;
        app.Backend.AllowCleanup = false;
        var rejected = await AssertRejectedReceipt(app, client, app.Blank(), 409, "INTAKE_CLOSED");
        var id = rejected.GetProperty("id").GetString()!;
        Assert.Equal(id, await app.Backend.CleanupAttempted.Task.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.True(app.Backend.StoredImages.ContainsKey(id));
        Assert.False(await app.Database.ExecuteAsync((tx, ct) => tx.Submissions.ExistsForBlankAsync("blank", ct), default));
        await app.StopHostAsync();
        app.Backend.ClockOffset = TimeSpan.FromSeconds(31);
        app.Backend.AllowCleanup = true;
        using var restarted = app.CreateClient();
        Assert.Equal(id, await app.Backend.ImageDeleted.Task.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.False(app.Backend.StoredImages.ContainsKey(id));
        Assert.Equal(rejected.ToString(), (await WaitForReceipt(app, restarted, id)).ToString());
        Assert.False(app.Backend.FirstEvent.Task.IsCompleted);
    }

    private static async Task<JsonElement> AssertRejectedReceipt(ApiFixture app, HttpClient client, object body, int status, string code)
    {
        using var posted = await app.Send(client, HttpMethod.Post, "/receipts", body);
        Assert.Equal(HttpStatusCode.Accepted, posted.StatusCode);
        var upload = await posted.Content.ReadFromJsonAsync<JsonElement>();
        var receipt = await WaitForReceipt(app, client, upload.GetProperty("id").GetString()!);
        Assert.Equal("rejected", receipt.GetProperty("status").GetString());
        var error = receipt.GetProperty("error");
        Assert.Equal(status, error.GetProperty("status").GetInt32());
        Assert.Equal(code, error.GetProperty("code").GetString());
        return receipt;
    }

    private static async Task<JsonElement> WaitForReceipt(ApiFixture app, HttpClient client, string id)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (true)
        {
            using var response = await app.Send(client, HttpMethod.Get, $"/receipts/{id}");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var data = await response.Content.ReadFromJsonAsync<JsonElement>();
            if (!data.TryGetProperty("status", out var status) || status.GetString() != "pending") return data;
            await Task.Delay(25, timeout.Token);
        }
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
        Assert.Equal(HttpStatusCode.Accepted, (await app.Send(client, HttpMethod.Post, "/receipts", app.Blank(), role)).StatusCode);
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
        if (kind is "mismatch" or "forged") await AssertRejectedReceipt(app, client, body, 422, code);
        else await Error(await app.Send(client, HttpMethod.Post, "/receipts", body), 422, code);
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
    [InlineData("unexpected", 503, "STORAGE_UNAVAILABLE")]
    public async Task InfrastructureFailuresDoNotLeakPrivateDetails(string kind, int status, string code)
    {
        await using var app = new ApiFixture(); app.Backend.Failure = kind switch
        {
            "timeout" => new OperationCanceledException("private dependency details"),
            "request" => new BadHttpRequestException("private request details"),
            _ => new InvalidOperationException("private database details")
        };
        using var client = app.CreateClient(); using var response = await app.Send(client, HttpMethod.Get, "/intake-sessions/game");
        var text = await response.Content.ReadAsStringAsync(); Assert.DoesNotContain("private", text);
        await Error(response, status, code);
    }

    private static async Task Error(HttpResponseMessage response, int status, string code)
    {
        using (response) { Assert.Equal(status, (int)response.StatusCode); Assert.Equal(code, (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString()); }
    }

    private sealed class ApiFixture : IAsyncDisposable
    {
        private readonly string directory = Path.Combine(Path.GetTempPath(), "olympiad-http-" + Guid.NewGuid());
        private WebApplicationFactory<Program>? factory;
        public SqliteDatabase Database { get; }
        public Dependencies Backend { get; } = new();
        public ApiFixture()
        {
            Directory.CreateDirectory(directory);
            Database = new SqliteDatabase($"Data Source={Path.Combine(directory, "intake.db")};Pooling=False");
        }
        private WebApplicationFactory<Program> BuildHost() => new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
            {
                builder.UseEnvironment("Testing");
                builder.ConfigureServices(services =>
                {
                    services.RemoveAll<SqliteDatabase>();
                    services.AddSingleton(Database);
                    services.AddSingleton<IImageQrDecoder>(new GatedDecoder(Backend));
                    services.AddSingleton<IClock>(new FixtureClock(Backend));
                    foreach (var name in new[] { "Games", "Teams", "Materials", "Identity", "Images", "Events" })
                        services.AddKeyedSingleton<HttpClient>(name, (_, _) => new HttpClient(Backend, disposeHandler: false) { BaseAddress = new Uri("https://dependencies.example/") });
                    services.AddSingleton<IIdentityProvider>(provider => new FaultInjectingIdentity(
                        new HttpIdentityProvider(provider.GetRequiredKeyedService<HttpClient>("Identity")), Backend));
                });
            });
        public HttpClient CreateClient() => (factory ??= BuildHost()).CreateClient();
        public object Blank(string token = "registered", string photographedToken = "registered", string mediaType = "image/png", bool legible = true)
        {
            var matrix = new QRCodeWriter().encode(photographedToken, BarcodeFormat.QR_CODE, 240, 240);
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
        public async ValueTask StopHostAsync() { if (factory is not null) { await factory.DisposeAsync(); factory = null; } }
        public async ValueTask DisposeAsync() { await StopHostAsync(); Backend.Dispose(); Directory.Delete(directory, true); }
    }

    private sealed class FaultInjectingIdentity(IIdentityProvider inner, Dependencies dependencies) : IIdentityProvider
    {
        public Task<Actor?> IntrospectAsync(string token, CancellationToken ct) => dependencies.Failure is { } error ? throw error : inner.IntrospectAsync(token, ct);
    }
    private sealed class FixtureClock(Dependencies backend) : IClock
    {
        public ValueTask<DateTimeOffset> NowAsync(CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            return ValueTask.FromResult(DateTimeOffset.UtcNow + backend.ClockOffset);
        }
    }
    private sealed class GatedDecoder(Dependencies backend) : IImageQrDecoder
    {
        private readonly SkiaQrDecoder decoder = new();
        public string Decode(ReadOnlyMemory<byte> image, string mediaType)
        {
            if (backend.BlockDecoder)
            {
                backend.DecoderEntered.TrySetResult();
                backend.ReleaseDecoder.Task.WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
            }
            return decoder.Decode(image, mediaType);
        }
    }
    private sealed class Dependencies : HttpMessageHandler
    {
        public Exception? Failure { get; set; }
        public DateTimeOffset Deadline { get; set; } = DateTimeOffset.UtcNow.AddHours(1);
        public int Version { get; set; } = 1;
        public bool Late { get; set; }
        public bool EventsAvailable { get; set; } = true;
        public bool BlockEvents { get; set; }
        public bool BlockDecoder { get; set; }
        public TimeSpan ClockOffset { get; set; }
        public bool CloseAfterImageSave { get; set; }
        public bool AllowCleanup { get; set; } = true;
        public System.Collections.Concurrent.ConcurrentDictionary<string, byte> StoredImages { get; } = new();
        public TaskCompletionSource DecoderEntered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseDecoder { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<string> CleanupAttempted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<string> ImageDeleted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<JsonElement> FirstEvent { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<JsonElement> DeliveredEvent { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath;
            var body = request.Content is null ? default : await request.Content.ReadFromJsonAsync<JsonElement>(ct);
            if (path == "/events")
            {
                // Capture the failure before waking the test that restores the transport.
                var available = EventsAvailable;
                FirstEvent.TrySetResult(body.Clone());
                if (BlockEvents) await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                if (!available) return new(HttpStatusCode.ServiceUnavailable);
                DeliveredEvent.TrySetResult(body.Clone());
            }
            if (path == "/images")
            {
                StoredImages.TryAdd(body.GetProperty("receiptId").GetString()!, 0);
                if (CloseAfterImageSave) { Deadline = DateTimeOffset.UtcNow.AddMinutes(-1); Version = 2; }
            }
            if (request.Method == HttpMethod.Delete && path.StartsWith("/images/", StringComparison.Ordinal))
            {
                var id = path.Split('/')[^1];
                CleanupAttempted.TrySetResult(id);
                if (!AllowCleanup) return new(HttpStatusCode.ServiceUnavailable);
                StoredImages.TryRemove(id, out _);
                ImageDeleted.TrySetResult(id);
                return new(HttpStatusCode.NoContent);
            }
            object result = path switch
            {
                "/auth/introspect" => Identity(body.GetProperty("token").GetString()!),
                "/games/game" => new { id = "game", admissionVersion = Version, status = "running", submissionDeadline = Deadline, lateSubmissionAllowed = Late },
                "/teams/team" => new { id = "team", gameId = "game", admitted = true },
                "/blank-verifications" => new { id = "blank", gameId = "game", teamId = "team", taskId = "task", taskNumber = "1" },
                "/images" => new { imageRef = "protected://answer" },
                "/events" => new { },
                _ => throw new InvalidOperationException("Unexpected dependency request: " + path)
            };
            if (path == "/blank-verifications" && body.GetProperty("qrToken").GetString() == "unknown")
                return new(HttpStatusCode.UnprocessableEntity) { Content = JsonContent.Create(new { code = "INVALID_QR" }) };
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(result) };
        }
        private static object Identity(string token) => new { active = token != "inactive", userId = token,
            roles = token == "multi" ? new[] { "checker", "observer" } : new[] { token } };
    }
}
