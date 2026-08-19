using System.Security.Cryptography;
using System.Text;

namespace DynWinRT.UnifiedLauncher;

internal static class RootIntegrity
{
    public static RootInventory Compute(string rootPath)
    {
        var root = Path.GetFullPath(rootPath);
        if (!Directory.Exists(root))
        {
            throw new LauncherException(
                $"Root directory does not exist: {root}",
                5);
        }

        var records = EnumerateFiles(root)
            .Select(
                path => new
                {
                    Path = path,
                    RelativePath = Path.GetRelativePath(root, path)
                        .Replace('\\', '/'),
                    Bytes = new FileInfo(path).Length,
                    Sha256 = HashFile(path),
                })
            .OrderBy(
                record => record.RelativePath,
                StringComparer.Ordinal)
            .ToList();

        using var aggregate = IncrementalHash.CreateHash(
            HashAlgorithmName.SHA256);
        foreach (var record in records)
        {
            var line = Encoding.UTF8.GetBytes(
                $"{record.RelativePath}|{record.Bytes}|"
                + $"{record.Sha256}\n");
            aggregate.AppendData(line);
        }

        return new RootInventory(
            SchemaVersion: 1,
            Root: root,
            FileCount: records.Count,
            TotalBytes: records.Sum(record => record.Bytes),
            AggregateSha256: Convert.ToHexString(
                aggregate.GetHashAndReset()));
    }

    public static string HashFile(string path)
    {
        using var stream = File.OpenRead(path);
        return Convert.ToHexString(SHA256.HashData(stream));
    }

    public static IReadOnlyList<string> EnumerateFiles(string root)
    {
        var files = new List<string>();
        var pending = new Stack<string>();
        pending.Push(Path.GetFullPath(root));
        while (pending.Count > 0)
        {
            var directory = pending.Pop();
            foreach (var file in Directory.EnumerateFiles(directory))
            {
                files.Add(Path.GetFullPath(file));
            }
            foreach (var child in Directory.EnumerateDirectories(directory))
            {
                var attributes = File.GetAttributes(child);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    continue;
                }
                pending.Push(child);
            }
        }
        return files;
    }
}
