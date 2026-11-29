using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Text;

namespace LanDrop
{
    /// <summary>
    /// Compact, standards-compliant ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1..10)
    /// rendered cleanly to PNG Data URL with zero external dependencies.
    /// </summary>
    public static class QrCodeGenerator
    {
        // Capacity in bytes for Byte mode, ECC Level L (Versions 1..10)
        private static readonly int[] DataCodewords = { 0, 19, 34, 55, 80, 108, 136, 156, 194, 232, 274 };
        private static readonly int[] EcPerBlock    = { 0,  7, 10, 15, 20,  26,  18,  20,  24,  30,  18 };
        private static readonly int[] NumBlocks     = { 0,  1,  1,  1,  1,   1,   2,   2,   2,   2,   4 };
        // Alignment pattern centers for versions 2..10
        private static readonly int[][] AlignCoords = {
            new int[0],
            new int[0],
            new[] { 6, 18 },
            new[] { 6, 22 },
            new[] { 6, 26 },
            new[] { 6, 30 },
            new[] { 6, 34 },
            new[] { 6, 22, 38 },
            new[] { 6, 24, 42 },
            new[] { 6, 26, 46 },
            new[] { 6, 28, 50 }
        };

        private static readonly byte[] GfExp = new byte[512];
        private static readonly byte[] GfLog = new byte[256];

        static QrCodeGenerator()
        {
            int x = 1;
            for (int i = 0; i < 255; i++)
            {
                GfExp[i] = (byte)x;
                GfLog[x] = (byte)i;
                x <<= 1;
                if ((x & 0x100) != 0) x ^= 0x11d;
            }
            for (int i = 255; i < 512; i++) GfExp[i] = GfExp[i - 255];
        }

        private static byte GfMul(byte a, byte b)
        {
            if (a == 0 || b == 0) return 0;
            return GfExp[GfLog[a] + GfLog[b]];
        }

        private static byte[] ComputeRs(byte[] data, int ecLen)
        {
            byte[] poly = { 1 };
            for (int i = 0; i < ecLen; i++)
            {
                var next = new byte[poly.Length + 1];
                byte factor = GfExp[i];
                for (int j = 0; j < poly.Length; j++)
                {
                    next[j] ^= poly[j];
                    next[j + 1] ^= GfMul(poly[j], factor);
                }
                poly = next;
            }

            var rem = new byte[ecLen];
            foreach (byte b in data)
            {
                byte factor = (byte)(b ^ rem[0]);
                Array.Copy(rem, 1, rem, 0, ecLen - 1);
                rem[ecLen - 1] = 0;
                for (int j = 0; j < ecLen; j++)
                    rem[j] ^= GfMul(poly[j + 1], factor);
            }
            return rem;
        }

        public static bool[,] Encode(string text)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(text ?? "");
            int version = 1;
            while (version <= 10)
            {
                int headerBits = 4 + (version <= 9 ? 8 : 16);
                if (headerBits + bytes.Length * 8 <= DataCodewords[version] * 8) break;
                version++;
            }
            if (version > 10) version = 10;

            int totalDataBytes = DataCodewords[version];
            var bits = new List<int>();
            Action<int, int> appendBits = (val, len) =>
            {
                for (int i = len - 1; i >= 0; i--) bits.Add((val >> i) & 1);
            };

            appendBits(0x4, 4); // Byte mode
            appendBits(bytes.Length, version <= 9 ? 8 : 16);
            foreach (byte b in bytes) appendBits(b, 8);
            int capBits = totalDataBytes * 8;
            appendBits(0, Math.Min(4, capBits - bits.Count));
            while (bits.Count % 8 != 0) bits.Add(0);
            int padIdx = 0;
            byte[] padBytes = { 0xEC, 0x11 };
            while (bits.Count < capBits)
            {
                appendBits(padBytes[padIdx & 1], 8);
                padIdx++;
            }

            var dataCw = new byte[totalDataBytes];
            for (int i = 0; i < totalDataBytes; i++)
            {
                int v = 0;
                for (int j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j];
                dataCw[i] = (byte)v;
            }

            int blocks = NumBlocks[version];
            int ecLen = EcPerBlock[version];
            int shortBlockLen = totalDataBytes / blocks;
            int longBlocks = totalDataBytes % blocks;
            var dataBlocks = new List<byte[]>();
            var ecBlocks = new List<byte[]>();
            int pos = 0;
            for (int i = 0; i < blocks; i++)
            {
                int blen = shortBlockLen + (i >= blocks - longBlocks ? 1 : 0);
                var blk = new byte[blen];
                Array.Copy(dataCw, pos, blk, 0, blen);
                pos += blen;
                dataBlocks.Add(blk);
                ecBlocks.Add(ComputeRs(blk, ecLen));
            }

            var finalCw = new List<byte>();
            int maxDataLen = shortBlockLen + (longBlocks > 0 ? 1 : 0);
            for (int i = 0; i < maxDataLen; i++)
                foreach (var blk in dataBlocks)
                    if (i < blk.Length) finalCw.Add(blk[i]);
            for (int i = 0; i < ecLen; i++)
                foreach (var ec in ecBlocks)
                    finalCw.Add(ec[i]);

            int size = version * 4 + 17;
            var modules = new bool[size, size];
            var isFunc = new bool[size, size];

            Action<int, int, bool> setFunc = (r, c, dark) =>
            {
                if (r >= 0 && r < size && c >= 0 && c < size)
                {
                    modules[r, c] = dark;
                    isFunc[r, c] = true;
                }
            };

            // Finder patterns + separators
            Action<int, int> drawFinder = (r0, c0) =>
            {
                for (int dr = -1; dr <= 7; dr++)
                    for (int dc = -1; dc <= 7; dc++)
                    {
                        int r = r0 + dr, c = c0 + dc;
                        if (r < 0 || r >= size || c < 0 || c >= size) continue;
                        bool dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
                            (dr == 0 || dr == 6 || dc == 0 || dc == 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
                        setFunc(r, c, dark);
                    }
            };
            drawFinder(0, 0);
            drawFinder(0, size - 7);
            drawFinder(size - 7, 0);

            // Timing patterns
            for (int i = 8; i < size - 8; i++)
            {
                setFunc(6, i, (i & 1) == 0);
                setFunc(i, 6, (i & 1) == 0);
            }

            // Alignment patterns
            var coords = AlignCoords[version];
            foreach (int r in coords)
            {
                foreach (int c in coords)
                {
                    if ((r == 6 && c == 6) || (r == 6 && c == size - 7) || (r == size - 7 && c == 6)) continue;
                    for (int dr = -2; dr <= 2; dr++)
                        for (int dc = -2; dc <= 2; dc++)
                            setFunc(r + dr, c + dc, Math.Max(Math.Abs(dr), Math.Abs(dc)) != 1);
                }
            }

            // Dark module & reserve format info
            setFunc(size - 8, 8, true);
            for (int i = 0; i <= 8; i++)
            {
                if (!isFunc[8, i]) setFunc(8, i, false);
                if (!isFunc[i, 8]) setFunc(i, 8, false);
            }
            for (int i = size - 8; i < size; i++)
            {
                if (!isFunc[8, i]) setFunc(8, i, false);
                if (!isFunc[i, 8]) setFunc(i, 8, false);
            }

            // Version info (v7..10)
            if (version >= 7)
            {
                int rem = version;
                for (int i = 0; i < 12; i++) rem = (rem << 1) ^ (((rem >> 11) & 1) * 0x1F25);
                int vbits = (version << 12) | rem;
                for (int i = 0; i < 18; i++)
                {
                    bool dark = ((vbits >> i) & 1) != 0;
                    int a = size - 11 + (i % 3);
                    int b = i / 3;
                    setFunc(a, b, dark);
                    setFunc(b, a, dark);
                }
            }

            // Place data bits (zigzag)
            int bitIdx = 0;
            int totalBits = finalCw.Count * 8;
            for (int right = size - 1; right >= 1; right -= 2)
            {
                if (right == 6) right = 5;
                bool upward = (((right + 1) & 2) == 0);
                for (int vert = 0; vert < size; vert++)
                {
                    int r = upward ? (size - 1 - vert) : vert;
                    for (int j = 0; j < 2; j++)
                    {
                        int c = right - j;
                        if (isFunc[r, c]) continue;
                        bool dark = false;
                        if (bitIdx < totalBits)
                        {
                            dark = ((finalCw[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) != 0;
                            bitIdx++;
                        }
                        // Apply Mask 0: (r + c) % 2 == 0
                        if (((r + c) & 1) == 0) dark = !dark;
                        modules[r, c] = dark;
                    }
                }
            }

            // Write Format Info for ECC-L (01) + Mask 0 (000) => 5-bit data = 01000 => 15-bit BCH + XOR 0x5412 = 0x77C4
            const int formatBits = 0x77C4;
            for (int i = 0; i <= 5; i++) modules[8, i] = ((formatBits >> (14 - i)) & 1) != 0;
            modules[8, 7] = ((formatBits >> 8) & 1) != 0;
            modules[8, 8] = ((formatBits >> 7) & 1) != 0;
            modules[7, 8] = ((formatBits >> 6) & 1) != 0;
            for (int i = 9; i < 15; i++) modules[14 - i, 8] = ((formatBits >> (14 - i)) & 1) != 0;

            for (int i = 0; i < 8; i++) modules[8, size - 1 - i] = ((formatBits >> i) & 1) != 0;
            for (int i = 8; i < 15; i++) modules[size - 15 + i, 8] = ((formatBits >> i) & 1) != 0;

            return modules;
        }

        public static string ToPngDataUrl(string text, int scale = 8, int margin = 2)
        {
            var m = Encode(text);
            int n = m.GetLength(0);
            int imgSize = (n + margin * 2) * scale;
            using (var bmp = new Bitmap(imgSize, imgSize, PixelFormat.Format24bppRgb))
            using (var g = Graphics.FromImage(bmp))
            using (var darkBrush = new SolidBrush(Color.FromArgb(15, 23, 42)))
            {
                g.Clear(Color.White);
                for (int r = 0; r < n; r++)
                    for (int c = 0; c < n; c++)
                        if (m[r, c])
                            g.FillRectangle(darkBrush, (c + margin) * scale, (r + margin) * scale, scale, scale);

                using (var ms = new MemoryStream())
                {
                    bmp.Save(ms, ImageFormat.Png);
                    return "data:image/png;base64," + Convert.ToBase64String(ms.ToArray());
                }
            }
        }
    }
}
