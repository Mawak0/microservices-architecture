using System.Collections.Concurrent;
using System.Text;
using Microsoft.Extensions.Caching.Memory;
using Olympiad.Intake.Application;
using Olympiad.Storage.S3;
using StackExchange.Redis;

namespace Olympiad.Intake.Infrastructure.Images;

public interface ISharedImages
{
    Task<byte[]?> GetAsync(string key);
    Task PutAsync(string key, byte[] bytes, TimeSpan lifetime);
}

public sealed class RedisImages : ISharedImages, IDisposable
{
    private readonly Task<ConnectionMultiplexer> connection;
    public RedisImages(string endpoint)
    {
        var settings = ConfigurationOptions.Parse(endpoint);
        settings.AbortOnConnectFail = false;
        settings.BacklogPolicy = BacklogPolicy.FailFast;
        settings.ConnectTimeout = 1000;
        settings.ConnectRetry = 1;
        settings.AsyncTimeout = 500;
        connection = ConnectionMultiplexer.ConnectAsync(settings);
    }

    private async Task<IDatabase> Database() =>
        (await connection.WaitAsync(TimeSpan.FromMilliseconds(500))).GetDatabase();

    public async Task<byte[]?> GetAsync(string key) =>
        (byte[]?)await (await Database()).StringGetAsync(key);

    public async Task PutAsync(string key, byte[] bytes, TimeSpan lifetime) =>
        await (await Database()).StringSetAsync(key, bytes, lifetime);

    public void Dispose() => _ = connection.ContinueWith(t => t.Result.Dispose(),
        TaskContinuationOptions.OnlyOnRanToCompletion | TaskContinuationOptions.ExecuteSynchronously);
}

public sealed class CachedImageReader : IImageReader, IDisposable
{
    private readonly IImageReader storage;
    private readonly ISharedImages? shared;
    private readonly MemoryCache local;
    private readonly TimeSpan lifetime;
    private readonly long capacity;
    private readonly SemaphoreSlim downloads = new(8);
    private readonly ConcurrentDictionary<string, TaskCompletionSource<byte[]>> loading = new();
    private long localHits, redisHits, storageReads, joined, cacheErrors, invalid;
    private long retryAt;

    public CachedImageReader(IImageReader storage, ISharedImages? shared, long capacity, TimeSpan lifetime)
    {
        this.storage = storage;
        this.shared = shared;
        this.capacity = capacity;
        this.lifetime = lifetime;
        local = new MemoryCache(new MemoryCacheOptions { SizeLimit = capacity });
    }

    public object Report() => new
    {
        localHits = Interlocked.Read(ref localHits), redisHits = Interlocked.Read(ref redisHits),
        storageReads = Interlocked.Read(ref storageReads), joined = Interlocked.Read(ref joined),
        cacheErrors = Interlocked.Read(ref cacheErrors), invalid = Interlocked.Read(ref invalid),
        active = loading.Count, capacity, ttlSeconds = lifetime.TotalSeconds
    };

    // GetImage first resolves the committed metadata, even on a hit. No mutable "latest" key.
    public async Task<byte[]> ReadAsync(ImageReference image, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var key = "sapientum:photo:v1:" + S3Objects.Digest(Encoding.UTF8.GetBytes(
            $"{image.Key}\n{image.DownloadRef}\n{image.ContentType}\n{image.Size}\n{image.Sha256}"));
        var owner = new TaskCompletionSource<byte[]>(TaskCreationOptions.RunContinuationsAsynchronously);
        var pending = loading.GetOrAdd(key, owner);
        if (pending == owner) _ = LoadAsync(key, image, owner);
        else Interlocked.Increment(ref joined);
        // An aborted tab must not cancel a shared download or mutate another consumer's bytes.
        return (await pending.Task.WaitAsync(ct)).ToArray();
    }

    private async Task LoadAsync(string key, ImageReference image, TaskCompletionSource<byte[]> pending)
    {
        byte[] bytes;
        try { bytes = await ReadCoreAsync(key, image); }
        catch (Exception ex)
        {
            loading.TryRemove(key, out _);
            pending.SetException(ex);
            return;
        }
        // Unregister before waking readers. A retry must never join a completed operation.
        loading.TryRemove(key, out _);
        pending.SetResult(bytes);
    }

    private async Task<byte[]> ReadCoreAsync(string key, ImageReference image)
    {
        if (local.TryGetValue(key, out byte[]? hit) && hit != null)
        {
            Interlocked.Increment(ref localHits);
            return hit;
        }

        var bytes = await FromRedisAsync(key, image);
        if (bytes is null)
        {
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(35));
            await downloads.WaitAsync(limit.Token);
            try
            {
                Interlocked.Increment(ref storageReads);
                bytes = await storage.ReadAsync(image, limit.Token);
            }
            finally { downloads.Release(); }
            // S3ImageStorage verifies length and digest before returning.
            if (Available)
            {
                try { await shared!.PutAsync(key, bytes, lifetime).WaitAsync(TimeSpan.FromMilliseconds(650)); }
                catch (Exception ex) when (CacheFailure(ex)) { PauseRedis(); }
            }
        }
        if (bytes.LongLength <= capacity)
            local.Set(key, bytes, new MemoryCacheEntryOptions().SetSize(bytes.Length)
                .SetAbsoluteExpiration(lifetime < TimeSpan.FromMinutes(2) ? lifetime : TimeSpan.FromMinutes(2)));
        return bytes;
    }

    private async Task<byte[]?> FromRedisAsync(string key, ImageReference image)
    {
        if (!Available) return null;
        try
        {
            var bytes = await shared!.GetAsync(key).WaitAsync(TimeSpan.FromMilliseconds(650));
            if (bytes == null) return null;
            if (bytes.LongLength == image.Size && S3Objects.Digest(bytes) == image.Sha256)
            {
                Interlocked.Increment(ref redisHits);
                return bytes;
            }
            Interlocked.Increment(ref invalid);
        }
        catch (Exception ex) when (CacheFailure(ex)) { PauseRedis(); }
        return null;
    }

    private bool Available => shared != null && Environment.TickCount64 >= Interlocked.Read(ref retryAt);
    private static bool CacheFailure(Exception ex) =>
        ex is RedisException or TimeoutException or IOException or OperationCanceledException or ObjectDisposedException;
    private void PauseRedis()
    {
        Interlocked.Increment(ref cacheErrors);
        Interlocked.Exchange(ref retryAt, Environment.TickCount64 + 5000);
    }
    public void Dispose() => local.Dispose();
}
