using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using Amazon.S3;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Npgsql;
using Olympiad.Storage.S3;
using Olympiad.Testing;
using SkiaSharp;
using Xunit;
using ZXing;
using ZXing.QrCode;

namespace Olympiad.Intake.Tests;

public sealed class IntakeProcessRestartTests
{
    [Fact]
    public async Task ProcessRestartCleansUpImageWhenIntakeClosesAfterTheS3Write()
    {
        var connectionString = TestDatabase.For(Guid.NewGuid().ToString());
        var storage = new S3Options(Environment.GetEnvironmentVariable("TEST_S3_ENDPOINT")!, "us-east-1",
            Environment.GetEnvironmentVariable("TEST_S3_ACCESS_KEY")!, Environment.GetEnvironmentVariable("TEST_S3_SECRET_KEY")!, "answer-images");
        using var s3 = storage.CreateClient();
        var dependencies = new Dependencies();
        await using var fixtures = await dependencies.StartAsync();
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        var image = Photograph();
        var body = new { qrToken = "registered", imageBase64 = Convert.ToBase64String(image), imageMediaType = "image/png", legibilityConfirmed = true };
        var uploadKey = Guid.NewGuid().ToString();
        string operation, location, receiptId, objectKey;
        int originalProcess;

        await using (var intake = await IntakeProcess.StartAsync(connectionString, fixtures.Urls.Single(), storage))
        {
            originalProcess = intake.Id;
            using var opened = await DurableHttp.Settled(() =>
                Send(intake.Client, HttpMethod.Put, "/intake-sessions/game", new { admissionVersion = 1 }, "open"));
            Assert.Equal(HttpStatusCode.OK, opened.StatusCode);
            dependencies.HoldFinalAdmission = true;
            using var queued = await Send(intake.Client, HttpMethod.Post, "/receipts", body, uploadKey);
            Assert.Equal(HttpStatusCode.Accepted, queued.StatusCode);
            operation = queued.Headers.GetValues("Operation-Id").Single();
            location = queued.Headers.GetValues("Operation-Location").Single();
            await dependencies.FinalAdmissionEntered.Task.WaitAsync(TimeSpan.FromSeconds(15));

            await using var pending = new NpgsqlCommand("SELECT receipt_id FROM submissions WHERE blank_id='blank'", connection);
            receiptId = Assert.IsType<string>(await pending.ExecuteScalarAsync());
            objectKey = S3Objects.Key(receiptId, Convert.ToHexString(SHA256.HashData(image)).ToLowerInvariant());
            Assert.Equal(image.LongLength, (await s3.GetObjectMetadataAsync(storage.Bucket, objectKey)).ContentLength);

            // Hold the final admission response until this process dies. A separate command closes the session.
            dependencies.CloseGame();
            using var closed = await DurableHttp.Settled(() => Send(intake.Client, HttpMethod.Post, "/intake-sessions/game/close",
                new { admissionVersion = 2 }, "close"));
            Assert.Equal(HttpStatusCode.OK, closed.StatusCode);
            var manifest = await closed.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("closed", manifest.GetProperty("status").GetString());
            Assert.Empty(manifest.GetProperty("receiptIds").EnumerateArray());
        }

        // The same database and S3 bucket must still hold the pending upload after the process has exited.
        Assert.Equal(image.LongLength, (await s3.GetObjectMetadataAsync(storage.Bucket, objectKey)).ContentLength);
        await using var restarted = await IntakeProcess.StartAsync(connectionString, fixtures.Urls.Single(), storage);
        Assert.NotEqual(originalProcess, restarted.Id);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(90));
        JsonElement state;
        do
        {
            state = await restarted.Client.GetFromJsonAsync<JsonElement>(location, timeout.Token);
            if (state.GetProperty("status").GetString() == "Failed") break;
            await Task.Delay(150, timeout.Token);
        } while (true);
        Assert.Equal(operation, state.GetProperty("operationId").GetString());
        Assert.Equal("INTAKE_CLOSED", state.GetProperty("lastError").GetString());

        // Compensation and the outbox run independently. Wait for the persisted removal to be acknowledged.
        await using var cleanup = new NpgsqlCommand("""
            SELECT delivered FROM outbox WHERE event_json::jsonb->>'type'='UploadAbandoned'
              AND event_json::jsonb->>'aggregateId'=@id
            """, connection);
        cleanup.Parameters.AddWithValue("id", receiptId);
        while (!Equals(await cleanup.ExecuteScalarAsync(timeout.Token), 1))
            await Task.Delay(150, timeout.Token);
        var missing = await Assert.ThrowsAsync<AmazonS3Exception>(() => s3.GetObjectMetadataAsync(storage.Bucket, objectKey));
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        await using var result = new NpgsqlCommand("""
            SELECT (SELECT count(*) FROM submissions WHERE blank_id='blank'),
                   (SELECT count(*) FROM receipts WHERE blank_id='blank'),
                   (SELECT count(*) FROM outbox WHERE event_json::jsonb->>'type'='ReceiptAccepted')
            """, connection);
        await using (var reader = await result.ExecuteReaderAsync(timeout.Token))
        {
            Assert.True(await reader.ReadAsync(timeout.Token));
            for (var i = 0; i < reader.FieldCount; i++) Assert.Equal(0L, reader.GetInt64(i));
        }
        Assert.Equal(0, dependencies.ReceiptDeliveries);
        using var rejectedReceipt = await restarted.Client.GetAsync($"/receipts/{receiptId}", timeout.Token);
        Assert.Equal(HttpStatusCode.NotFound, rejectedReceipt.StatusCode);
        using var replay = await Send(restarted.Client, HttpMethod.Post, "/receipts", body, uploadKey);
        Assert.Equal(HttpStatusCode.Conflict, replay.StatusCode);
        Assert.Equal(operation, replay.Headers.GetValues("Operation-Id").Single());
        Assert.Equal("INTAKE_CLOSED", (await replay.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
    }

    private static async Task<HttpResponseMessage> Send(HttpClient client, HttpMethod method, string path, object body, string key)
    {
        using var request = new HttpRequestMessage(method, path) { Content = JsonContent.Create(body) };
        request.Headers.Add("Idempotency-Key", key);
        return await client.SendAsync(request);
    }

    private static byte[] Photograph()
    {
        var matrix = new QRCodeWriter().encode("registered", BarcodeFormat.QR_CODE, 240, 240);
        using var bitmap = new SKBitmap(matrix.Width, matrix.Height);
        for (var y = 0; y < matrix.Height; y++)
        for (var x = 0; x < matrix.Width; x++)
            bitmap.SetPixel(x, y, matrix[x, y] ? SKColors.Black : SKColors.White);
        using var image = bitmap.Encode(SKEncodedImageFormat.Png, 100);
        return image.ToArray();
    }

    private sealed class Dependencies
    {
        private volatile bool closed;
        private int admissionReads, receiptDeliveries;
        private readonly DateTimeOffset deadline = DateTimeOffset.UtcNow.AddHours(1);
        public volatile bool HoldFinalAdmission;
        public int ReceiptDeliveries => Volatile.Read(ref receiptDeliveries);
        public TaskCompletionSource FinalAdmissionEntered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public void CloseGame() => closed = true;

        public async Task<WebApplication> StartAsync()
        {
            var builder = WebApplication.CreateSlimBuilder();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Logging.ClearProviders();
            var app = builder.Build();
            app.MapPost("/auth/introspect", () => new { active = true, userId = "observer", roles = new[] { "observer", "integration" } });
            app.MapPost("/blank-verifications", () => new { id = "blank", gameId = "game", teamId = "team", taskId = "task", taskNumber = "1" });
            app.MapGet("/teams/team", () => new { id = "team", gameId = "game", admitted = true });
            app.MapGet("/games/game", async (CancellationToken ct) =>
            {
                if (HoldFinalAdmission && Interlocked.Increment(ref admissionReads) == 2)
                {
                    FinalAdmissionEntered.TrySetResult();
                    await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                }
                var isClosed = closed;
                return new { id = "game", admissionVersion = isClosed ? 2 : 1, status = isClosed ? "submission-closed" : "running",
                    submissionDeadline = isClosed ? deadline.AddHours(-2) : deadline, lateSubmissionAllowed = false };
            });
            app.MapPost("/integrations/intake-closures", () => Results.NoContent());
            app.MapPost("/integrations/receipts", () =>
            {
                Interlocked.Increment(ref receiptDeliveries);
                return Results.StatusCode(503);
            });
            await app.StartAsync();
            return app;
        }
    }

    private sealed class IntakeProcess(Process process, HttpClient client) : IAsyncDisposable
    {
        public HttpClient Client { get; } = client;
        public int Id => process.Id;

        public static async Task<IntakeProcess> StartAsync(string connectionString, string dependencies, S3Options storage)
        {
            using var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var address = new Uri($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}");
            listener.Stop();
            var info = new ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet")
            { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
            info.ArgumentList.Add(typeof(Program).Assembly.Location);
            info.Environment["ASPNETCORE_URLS"] = address.AbsoluteUri;
            info.Environment["ASPNETCORE_ENVIRONMENT"] = "Production";
            info.Environment["DOTNET_ENVIRONMENT"] = "Production";
            info.Environment["Storage__ConnectionString"] = connectionString;
            info.Environment["Dependencies__BaseUrl"] = dependencies;
            info.Environment["S3__Endpoint"] = storage.Endpoint;
            info.Environment["S3__Region"] = storage.Region;
            info.Environment["S3__AccessKey"] = storage.AccessKey;
            info.Environment["S3__SecretKey"] = storage.SecretKey;
            info.Environment["Workflows__Enabled"] = "true";
            info.Environment["Workflows__LeaseSeconds"] = "20";
            var process = Process.Start(info) ?? throw new InvalidOperationException("Intake did not start.");
            var lines = new ConcurrentQueue<string>();
            process.OutputDataReceived += (_, e) => { if (e.Data is { } line) lines.Enqueue(line); };
            process.ErrorDataReceived += (_, e) => { if (e.Data is { } line) lines.Enqueue(line); };
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            var client = new HttpClient { BaseAddress = address, Timeout = TimeSpan.FromSeconds(10) };
            client.DefaultRequestHeaders.Authorization = new("Bearer", "observer");
            var instance = new IntakeProcess(process, client);
            try
            {
                for (var attempt = 0; attempt < 150 && !process.HasExited; attempt++)
                {
                    try { using var health = await client.GetAsync("/health"); if (health.IsSuccessStatusCode) return instance; }
                    catch (HttpRequestException) { }
                    await Task.Delay(100);
                }
                throw new InvalidOperationException("Intake failed to become ready.\n" + string.Join('\n', lines));
            }
            catch
            {
                await instance.DisposeAsync();
                throw;
            }
        }

        public async ValueTask DisposeAsync()
        {
            Client.Dispose();
            if (!process.HasExited) process.Kill();
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
            process.Dispose();
        }
    }
}
