package com.immersivecinematics.editor.webview;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * 预览画面的 2D 矩形减法：把 {@code object-fit: contain} 后的图像矩形减去一组遮挡矩形，
 * 得到互不重叠的可见子矩形及其纹理坐标。
 *
 * <p>遮挡矩形以预览元素 body 内容盒为基准归一化到 {@code [0, 1]}，与 contain 后的图像
 * 矩形求交后才参与减法；因此信箱留白区域不会错误地遮挡画面。本类只做纯几何计算，
 * 不依赖 Minecraft / OpenGL，也不修改任何渲染状态。</p>
 *
 * <p>结果最多 {@link #MAX_PIECES} 块。遮挡非常碎时会保守地少画一部分可见块（只丢弃
 * 已经排除遮挡的子矩形），绝不会把被遮挡像素画出来。</p>
 */
public final class PreviewOcclusionMath {

    /** 单帧最多返回的可见块数量。 */
    public static final int MAX_PIECES = 64;

    /** 面积 / 长度小于该值的碎片视为不可见。 */
    private static final double EPSILON = 1.0e-9d;

    private PreviewOcclusionMath() {
    }

    /**
     * 一块可见子矩形及其纹理坐标。
     *
     * <p>{@code u0/v0} 对应子矩形左上角，{@code u1/v1} 对应右下角。{@code v} 已按纹理
     * 上传方向换算：{@code flipY} 为 {@code true} 时，屏幕越往下 {@code v} 越小，与
     * {@code EditorPreview} 原有的垂直 UV 方向一致。</p>
     */
    public record Quad(double x, double y, double width, double height,
                       double u0, double v0, double u1, double v1) {
    }

    /**
     * 计算图像矩形减去遮挡后的可见块。
     *
     * @param imageX       contain 后图像矩形的左上角 X
     * @param imageY       contain 后图像矩形的左上角 Y
     * @param imageWidth   contain 后图像矩形的宽度，必须为正
     * @param imageHeight  contain 后图像矩形的高度，必须为正
     * @param bodyX        预览元素 body 内容盒的左上角 X
     * @param bodyY        预览元素 body 内容盒的左上角 Y
     * @param bodyWidth    预览元素 body 内容盒的宽度
     * @param bodyHeight   预览元素 body 内容盒的高度
     * @param flipY        纹理上传时 Y 轴是否翻转（与 {@code EditorFrameSource.Lease#flipY()} 一致）
     * @param occluders    归一化遮挡矩形，每项 {@code {x, y, width, height}}，相对 body 内容盒；
     *                     允许为 {@code null}，非法项被忽略
     * @return 互不重叠的可见块；图像无效或全遮挡时为空列表
     */
    public static List<Quad> compute(double imageX, double imageY,
                                     double imageWidth, double imageHeight,
                                     double bodyX, double bodyY,
                                     double bodyWidth, double bodyHeight,
                                     boolean flipY, List<double[]> occluders) {
        if (!finite(imageX, imageY, imageWidth, imageHeight)
                || !(imageWidth > EPSILON) || !(imageHeight > EPSILON)) {
            return List.of();
        }

        double imageMaxX = imageX + imageWidth;
        double imageMaxY = imageY + imageHeight;
        List<Rect> pieces = new ArrayList<>(1);
        pieces.add(new Rect(imageX, imageY, imageWidth, imageHeight));

        boolean validBody = finite(bodyX, bodyY, bodyWidth, bodyHeight)
                && bodyWidth > EPSILON && bodyHeight > EPSILON;
        if (validBody && occluders != null && !occluders.isEmpty()) {
            for (double[] normalized : occluders) {
                Rect cut = occluderRect(normalized,
                        bodyX, bodyY, bodyWidth, bodyHeight,
                        imageX, imageY, imageMaxX, imageMaxY);
                if (cut == null) {
                    continue;
                }
                List<Rect> remaining = new ArrayList<>(Math.max(1, pieces.size() * 2));
                for (Rect piece : pieces) {
                    subtract(piece, cut, remaining);
                }
                pieces = remaining;
                if (pieces.isEmpty()) {
                    break;
                }
                if (pieces.size() > MAX_PIECES) {
                    pieces = largest(pieces);
                }
            }
        }
        if (pieces.isEmpty()) {
            return List.of();
        }

        List<Quad> quads = new ArrayList<>(pieces.size());
        for (Rect piece : pieces) {
            double u0 = clamp01((piece.x - imageX) / imageWidth);
            double u1 = clamp01((piece.x + piece.width - imageX) / imageWidth);
            double top = clamp01((piece.y - imageY) / imageHeight);
            double bottom = clamp01((piece.y + piece.height - imageY) / imageHeight);
            double v0 = flipY ? 1.0d - top : top;
            double v1 = flipY ? 1.0d - bottom : bottom;
            quads.add(new Quad(piece.x, piece.y, piece.width, piece.height,
                    u0, v0, u1, v1));
        }
        return List.copyOf(quads);
    }

    /**
     * 把归一化遮挡矩形换算到 body 内容盒坐标，并裁剪到图像矩形；没有重叠时返回 {@code null}。
     */
    private static Rect occluderRect(double[] normalized,
                                     double bodyX, double bodyY,
                                     double bodyWidth, double bodyHeight,
                                     double imageX, double imageY,
                                     double imageMaxX, double imageMaxY) {
        if (normalized == null || normalized.length < 4
                || !finite(normalized[0], normalized[1], normalized[2], normalized[3])) {
            return null;
        }
        double x0 = bodyX + normalized[0] * bodyWidth;
        double y0 = bodyY + normalized[1] * bodyHeight;
        double x1 = x0 + normalized[2] * bodyWidth;
        double y1 = y0 + normalized[3] * bodyHeight;
        if (x1 < x0) {
            double swap = x0;
            x0 = x1;
            x1 = swap;
        }
        if (y1 < y0) {
            double swap = y0;
            y0 = y1;
            y1 = swap;
        }
        x0 = Math.max(x0, imageX);
        y0 = Math.max(y0, imageY);
        x1 = Math.min(x1, imageMaxX);
        y1 = Math.min(y1, imageMaxY);
        if (!(x1 - x0 > EPSILON) || !(y1 - y0 > EPSILON)) {
            return null;
        }
        return new Rect(x0, y0, x1 - x0, y1 - y0);
    }

    /**
     * 从一块可见矩形中减去遮挡；最多产生四个互不重叠的子矩形。
     */
    private static void subtract(Rect piece, Rect cut, List<Rect> out) {
        double px0 = piece.x;
        double py0 = piece.y;
        double px1 = piece.x + piece.width;
        double py1 = piece.y + piece.height;
        double cx0 = cut.x;
        double cy0 = cut.y;
        double cx1 = cut.x + cut.width;
        double cy1 = cut.y + cut.height;
        if (cx1 <= px0 || cx0 >= px1 || cy1 <= py0 || cy0 >= py1) {
            out.add(piece);
            return;
        }

        // 遮挡上方与下方的整宽条带。
        if (cy0 > py0) {
            add(out, px0, py0, px1, cy0);
        }
        if (cy1 < py1) {
            add(out, px0, cy1, px1, py1);
        }
        // 遮挡高度范围内的左右条带，避免与上下条带重叠。
        double middleY0 = Math.max(py0, cy0);
        double middleY1 = Math.min(py1, cy1);
        if (cx0 > px0) {
            add(out, px0, middleY0, cx0, middleY1);
        }
        if (cx1 < px1) {
            add(out, cx1, middleY0, px1, middleY1);
        }
    }

    private static void add(List<Rect> out, double x0, double y0, double x1, double y1) {
        double width = x1 - x0;
        double height = y1 - y0;
        if (width > EPSILON && height > EPSILON) {
            out.add(new Rect(x0, y0, width, height));
        }
    }

    /**
     * 超过预算时保留面积最大的块。被丢弃的块本身已经排除了遮挡，少画不会漏出遮挡内容。
     */
    private static List<Rect> largest(List<Rect> pieces) {
        List<Rect> sorted = new ArrayList<>(pieces);
        sorted.sort(Comparator.comparingDouble(Rect::area).reversed());
        return new ArrayList<>(sorted.subList(0, MAX_PIECES));
    }

    private static boolean finite(double first, double second, double third, double fourth) {
        return Double.isFinite(first) && Double.isFinite(second)
                && Double.isFinite(third) && Double.isFinite(fourth);
    }

    private static double clamp01(double value) {
        if (value <= 0.0d) {
            return 0.0d;
        }
        if (value >= 1.0d) {
            return 1.0d;
        }
        return value;
    }

    private record Rect(double x, double y, double width, double height) {
        private double area() {
            return width * height;
        }
    }
}
