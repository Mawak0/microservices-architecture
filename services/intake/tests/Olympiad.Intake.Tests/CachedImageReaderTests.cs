using System.Text.Json;
using Olympiad.Intake.Application;
using Olympiad.Intake.Infrastructure.Images;
using Olympiad.Storage.S3;
using Xunit;

namespace Olympiad.Intake.Tests;

public class CachedImageReaderTests
{
    private static readonly byte[] Photo = [1, 2, 3];
    private static readonly ImageReference Image = new("object", "image/png", 3, S3Objects.Digest(Photo), "/versions/1");

    [Fact]
    public async Task FiveHundredReadersShareOneDownloadAndCancellationDoesNotPoisonIt()
    {
        var gate = new TaskCompletionSource<byte[]>(TaskCreationOptions.RunContinuationsAsynchronously);
        var source = new Source { Download = () => gate.Task };
        using var cache = new CachedImageReader(source, null, 10, TimeSpan.FromMinutes(5));
        using var tab = new CancellationTokenSource();
        var first = cache.ReadAsync(Image, tab.Token);
        var readers = Enumerable.Range(0, 500).Select(_ => cache.ReadAsync(Image, default)).ToArray();
        tab.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
        gate.SetResult(Photo);
        foreach (var bytes in await Task.WhenAll(readers)) { Assert.Equal(Photo, bytes); bytes[0] = 9; }
        Assert.Equal(Photo, await cache.ReadAsync(Image, default));
        Assert.Equal(1, source.Reads);
        var report = JsonSerializer.SerializeToElement(cache.Report());
        Assert.Equal(500, report.GetProperty("joined").GetInt32());
        Assert.Equal(1, report.GetProperty("localHits").GetInt32());
    }

    [Fact]
    public async Task SharedCacheSurvivesProcessChangeAndKeysDoNotAlias()
    {
        var source = new Source();
        var shared = new Shared();
        using (var cold = new CachedImageReader(source, shared, 0, TimeSpan.FromMinutes(1)))
            await cold.ReadAsync(Image, default);
        using var warm = new CachedImageReader(source, shared, 2, TimeSpan.FromMinutes(1));
        Assert.Equal(Photo, await warm.ReadAsync(Image, default));
        Assert.Equal(1, source.Reads);
        await warm.ReadAsync(Image with { Key = "another" }, default);
        await warm.ReadAsync(Image with { DownloadRef = "/versions/2" }, default);
        Assert.Equal(3, source.Reads);
        shared.Data[shared.Data.Keys.First()] = [3, 2, 1];
        Assert.Equal(Photo, await warm.ReadAsync(Image, default));
        Assert.Equal(4, source.Reads);
        Assert.Equal(1, JsonSerializer.SerializeToElement(warm.Report()).GetProperty("invalid").GetInt32());
    }

    [Fact]
    public async Task UnavailableRedisEndpointDoesNotBlockStorageOrNextLocalHit()
    {
        // Reserve a loopback port without listening. The real client cannot establish a connection.
        using var reserved = new System.Net.Sockets.Socket(System.Net.Sockets.AddressFamily.InterNetwork,
            System.Net.Sockets.SocketType.Stream, System.Net.Sockets.ProtocolType.Tcp);
        reserved.Bind(new System.Net.IPEndPoint(System.Net.IPAddress.Loopback, 0));
        using var redis = new RedisImages(reserved.LocalEndPoint!.ToString()!);
        var source = new Source();
        using var cache = new CachedImageReader(source, redis, 10, TimeSpan.FromMinutes(1));
        Assert.Equal(Photo, await cache.ReadAsync(Image, default).WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Equal(Photo, await cache.ReadAsync(Image, default));
        Assert.Equal(1, source.Reads);
        var report = JsonSerializer.SerializeToElement(cache.Report());
        Assert.Equal(1, report.GetProperty("cacheErrors").GetInt32());
        Assert.Equal(1, report.GetProperty("localHits").GetInt32());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RedisFailureBypassesCacheEvenOnWrite(bool read)
    {
        var shared = new Shared { FailRead = read, FailWrite = !read };
        var source = new Source();
        using var cache = new CachedImageReader(source, shared, 0, TimeSpan.FromMinutes(1));
        for (var i = 0; i < 2; ++i) Assert.Equal(Photo, await cache.ReadAsync(Image, default));
        Assert.Equal(2, source.Reads);
        Assert.Equal(1, shared.Lookups);
        Assert.Equal(1, JsonSerializer.SerializeToElement(cache.Report()).GetProperty("cacheErrors").GetInt32());
    }

    [Fact]
    public async Task FailedStorageIsRetriedAndExpiredBytesAreEvicted()
    {
        var source = new Source { Download = () => throw new IOException() };
        using var cache = new CachedImageReader(source, null, 10, TimeSpan.FromMilliseconds(20));
        await Assert.ThrowsAsync<IOException>(() => cache.ReadAsync(Image, default));
        source.Download = () => Task.FromResult(Photo);
        await cache.ReadAsync(Image, default);
        await Task.Delay(60);
        await cache.ReadAsync(Image, default);
        Assert.Equal(3, source.Reads);
    }

    private sealed class Source : IImageReader
    {
        public int Reads;
        public Func<Task<byte[]>> Download = () => Task.FromResult(Photo);
        public Task<byte[]> ReadAsync(ImageReference image, CancellationToken ct)
        {
            Interlocked.Increment(ref Reads);
            return Download();
        }
    }

    private sealed class Shared : ISharedImages
    {
        public Dictionary<string, byte[]> Data { get; } = new();
        public bool FailRead, FailWrite;
        public int Lookups;
        public Task<byte[]?> GetAsync(string key)
        {
            Lookups++;
            if (FailRead) throw new IOException();
            return Task.FromResult(Data.GetValueOrDefault(key));
        }
        public Task PutAsync(string key, byte[] bytes, TimeSpan lifetime)
        {
            if (FailWrite) throw new TimeoutException();
            Assert.Equal(TimeSpan.FromMinutes(1), lifetime);
            Data[key] = bytes;
            return Task.CompletedTask;
        }
    }
}
