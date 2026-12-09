using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices.JavaScript;
using StardewValley;

namespace ArxNet;

// The bridge to the page's online module (Online.js): it finds peers through Firebase and
// carries their bytes over WebRTC; this side turns those bytes back into game messages.
public static partial class Wire
{
    // The farmhand side names its one peer, the host, by this id.
    public const string HostPeer = "host";
    // Room codes skip letters and digits that read alike (0/O, 1/I/L).
    public const string Alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    public const int CodeLength = 6;

    public static ArxClient Client;
    static bool Broken;
    static bool Hosting;

    [JSImport("globalThis.ArxWire.available")]
    private static partial bool Available();

    [JSImport("globalThis.ArxWire.host")]
    private static partial void HostRoom(string farm);

    [JSImport("globalThis.ArxWire.join")]
    private static partial void JoinRoom(string code);

    [JSImport("globalThis.ArxWire.send")]
    private static partial void Send(string peer, byte[] frame);

    [JSImport("globalThis.ArxWire.close")]
    private static partial void ClosePeer(string peer);

    [JSImport("globalThis.ArxWire.stop")]
    private static partial void StopRoom();

    // An older launcher has no online module; a missing import must not take the game down.
    static bool Call(Action action)
    {
        if (Broken) return false;
        try
        {
            action();
            return true;
        }
        catch (Exception Failure)
        {
            Broken = true;
            Console.WriteLine("[ArxNet] online module unavailable: " + Failure.Message);
            return false;
        }
    }

    public static bool Enabled
    {
        get
        {
            bool Result = false;
            return Call(() => Result = Available()) && Result;
        }
    }

    // A typed address is a room code when it is six code letters, ignoring case, spaces and dashes.
    public static string RoomCode(string address)
    {
        if (string.IsNullOrWhiteSpace(address)) return null;
        var Code = new string(address.Where(Letter => !char.IsWhiteSpace(Letter) && Letter != '-').ToArray()).ToUpperInvariant();
        if (Code.Length != CodeLength || Code.Any(Letter => Alphabet.IndexOf(Letter) < 0)) return null;
        return Code;
    }

    public static bool Join(string code) => Enabled && Call(() => JoinRoom(code));

    // Opens a room while this game hosts a loaded farm, closes it when hosting ends.
    public static void Advertise()
    {
        bool Should = Hub.Server != null && Game1.IsMasterGame && Game1.hasLoadedGame;
        if (Should == Hosting) return;
        if (Should)
        {
            if (!Enabled) return;
            Hosting = Call(() => HostRoom(Game1.player.farmName.Value ?? ""));
            if (Hosting) Console.WriteLine("[ArxNet] opening an online room for " + Game1.player.farmName.Value + " Farm");
        }
        else
        {
            Hosting = false;
            Call(StopRoom);
            foreach (var Item in Hub.Remote.Values.Where(Item => Item.ServerSide).ToList()) Item.Open = false;
            Console.WriteLine("[ArxNet] online room closed");
        }
    }

    public static void Opened(string peer)
    {
        if (peer == HostPeer)
        {
            if (Hub.Remote.TryGetValue(peer, out var Line) && Line.Open)
            {
                Line.Live = true;
                Client?.Opened();
            }
            else Call(() => ClosePeer(peer));
            return;
        }
        if (Hub.Server == null || !Hosting)
        {
            Call(() => ClosePeer(peer));
            return;
        }
        if (Hub.Remote.TryGetValue(peer, out var Old)) Old.Open = false;
        var Made = new Pipe(peer, peer, serverSide: true) { Live = true };
        Hub.Remote[peer] = Made;
        Hub.Waiting.Add(Made);
    }

    // A frame is a run of messages, each an int32 length and that many bytes.
    public static void Received(string peer, byte[] frame)
    {
        if (!Hub.Remote.TryGetValue(peer, out var Line) || !Line.Open) return;
        using var Reader = new BinaryReader(new MemoryStream(frame));
        while (Reader.BaseStream.Position < frame.Length)
        {
            int Size = Reader.ReadInt32();
            if (Size < 0 || Size > frame.Length) throw new InvalidDataException("bad message size " + Size + " from " + peer);
            Line.Inbox.Enqueue(Reader.ReadBytes(Size));
        }
    }

    public static void Closed(string peer, string reason)
    {
        if (!Hub.Remote.TryGetValue(peer, out var Line)) return;
        Line.Open = false;
        Hub.Remote.Remove(peer);
        if (peer == HostPeer) Client?.Fail(string.IsNullOrEmpty(reason) ? "The host closed the connection." : reason);
        else Console.WriteLine("[ArxNet] online peer " + peer + " closed: " + reason);
    }

    // Sends each live online pipe's queued messages as one frame, and closes pipes the game dropped.
    public static void Flush()
    {
        if (Hub.Remote.Count == 0) return;
        foreach (var Pair in Hub.Remote.ToList())
        {
            var Line = Pair.Value;
            if (!Line.Open)
            {
                Hub.Remote.Remove(Pair.Key);
                Call(() => ClosePeer(Pair.Key));
                continue;
            }
            if (!Line.Live || Line.Outbox.Count == 0) continue;
            var Stream = new MemoryStream();
            using (var Writer = new BinaryWriter(Stream))
            {
                while (Line.Outbox.Count > 0)
                {
                    var Message = Line.Outbox.Dequeue();
                    Writer.Write(Message.Length);
                    Writer.Write(Message);
                }
            }
            var Frame = Stream.ToArray();
            Call(() => Send(Pair.Key, Frame));
        }
    }
}
