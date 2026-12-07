using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Printing;

namespace ElevenBakery.LabelPrinting {
    public class Label {
        public string Name;
        public string SkuName;
        public int CopyIndex;
        public int CopyCount;
    }

    public static class LabelPrinter {
        private const float WidthMm = 40f;
        private const float HeightMm = 30f;
        private static readonly StringFormat TextFormat = new StringFormat { Trimming = StringTrimming.None, FormatFlags = StringFormatFlags.NoClip };

        public static string[] Printers() {
            var names = new List<string>();
            foreach (string name in PrinterSettings.InstalledPrinters) names.Add(name);
            return names.ToArray();
        }

        private static Font FitFont(Graphics graphics, string text, RectangleF rect, float max, float min, FontStyle style) {
            for (float size = max; size >= min - 0.01f; size -= 0.25f) {
                var font = new Font("Microsoft YaHei", size, style, GraphicsUnit.Point);
                var measured = graphics.MeasureString(text, font, new SizeF(rect.Width, 1000f), TextFormat);
                if (measured.Height <= rect.Height + 0.01f && measured.Width <= rect.Width + 0.01f) return font;
                font.Dispose();
            }
            throw new InvalidOperationException("标签内容过长，40×30mm 内无法完整显示；请缩短品名或规格后重新建立任务。");
        }

        private static void DrawText(Graphics graphics, string text, RectangleF rect, float max, float min, FontStyle style) {
            if (String.IsNullOrEmpty(text)) return;
            using (var font = FitFont(graphics, text, rect, max, min, style)) graphics.DrawString(text, font, Brushes.Black, rect, TextFormat);
        }

        private static void DrawLabel(Graphics graphics, string shopName, string orderNo, Label label, bool mock) {
            graphics.PageUnit = GraphicsUnit.Millimeter;
            graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.SingleBitPerPixelGridFit;
            graphics.SmoothingMode = SmoothingMode.None;
            // Everything stays inside a 2mm inset, leaving room for the printer's physical edge.
            DrawText(graphics, (mock ? "测试标签 · " : "") + shopName, new RectangleF(2f, 1.3f, 36f, 3.3f), 7f, 5f, FontStyle.Regular);
            DrawText(graphics, label.Name, new RectangleF(2f, 5f, 36f, 8.8f), 11f, 6.5f, FontStyle.Bold);
            DrawText(graphics, String.IsNullOrEmpty(label.SkuName) ? "标准规格" : label.SkuName, new RectangleF(2f, 14f, 36f, 5.5f), 8f, 5.5f, FontStyle.Regular);
            DrawText(graphics, String.Format("第 {0}/{1} 份", label.CopyIndex, label.CopyCount), new RectangleF(2f, 20f, 36f, 3.2f), 7f, 5.5f, FontStyle.Regular);
            DrawText(graphics, "订单 " + orderNo, new RectangleF(2f, 23.3f, 36f, 5.1f), 6.5f, 4.5f, FontStyle.Regular);
        }

        public static void Preflight(string printerName, string shopName, string orderNo, Label[] labels, bool mock) {
            if (labels == null || labels.Length == 0 || labels.Length > 200) throw new InvalidOperationException("标签数量无效。");
            var settings = new PrinterSettings { PrinterName = printerName };
            if (!settings.IsValid) throw new InvalidOperationException("未找到所选打印机，请先安装芯烨驱动并连接 USB。");
            var bounds = settings.DefaultPageSettings.Bounds;
            float defW = bounds.Width * 0.254f;
            float defH = bounds.Height * 0.254f;
            bool matchPortrait = Math.Abs(defW - WidthMm) <= 2f && Math.Abs(defH - HeightMm) <= 2f;
            bool matchLandscape = Math.Abs(defW - HeightMm) <= 2f && Math.Abs(defH - WidthMm) <= 2f;
            if (!matchPortrait && !matchLandscape) {
                throw new InvalidOperationException(String.Format("驱动当前默认纸张为 {0:0}×{1:0}mm，不是 40×30mm 标签纸，请在 Windows 打印机首选项修改后再打。", defW, defH));
            }
            using (var bitmap = new Bitmap(320, 240)) {
                bitmap.SetResolution(203f, 203f);
                using (var graphics = Graphics.FromImage(bitmap)) foreach (var label in labels) DrawLabel(graphics, shopName, orderNo, label, mock);
            }
        }

        public static void Print(string printerName, string shopName, string orderNo, Label[] labels, bool mock) {
            Preflight(printerName, shopName, orderNo, labels, mock);
            using (var document = new PrintDocument()) {
                document.PrinterSettings.PrinterName = printerName;
                document.PrinterSettings.Copies = 1;
                document.DocumentName = "十一的面包 商品标签 " + orderNo;
                document.PrintController = new StandardPrintController();
                document.OriginAtMargins = false;
                document.DefaultPageSettings.Landscape = false;
                document.DefaultPageSettings.Margins = new Margins(0, 0, 0, 0);
                document.DefaultPageSettings.PaperSize = new PaperSize("Eleven 40x30mm", (int)Math.Round(WidthMm / 0.254f), (int)Math.Round(HeightMm / 0.254f));
                int index = 0;
                document.PrintPage += delegate(object sender, PrintPageEventArgs args) {
                    float actualWidth = args.PageBounds.Width * 0.254f;
                    float actualHeight = args.PageBounds.Height * 0.254f;
                    if (Math.Abs(actualWidth - WidthMm) > 2f || Math.Abs(actualHeight - HeightMm) > 2f) throw new InvalidOperationException("驱动未使用 40×30mm 标签纸，请在 Windows 打印机首选项设置纸张尺寸。");
                    args.Graphics.PageUnit = GraphicsUnit.Millimeter;
                    args.Graphics.TranslateTransform(-args.PageSettings.HardMarginX * 0.254f, -args.PageSettings.HardMarginY * 0.254f);
                    DrawLabel(args.Graphics, shopName, orderNo, labels[index], mock);
                    index++;
                    args.HasMorePages = index < labels.Length;
                };
                document.Print();
            }
        }
    }
}
