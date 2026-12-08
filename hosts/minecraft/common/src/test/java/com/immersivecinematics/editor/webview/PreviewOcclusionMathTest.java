package com.immersivecinematics.editor.webview;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@link PreviewOcclusionMath} 的纯几何测试：不加载 Minecraft / OpenGL。
 */
class PreviewOcclusionMathTest {

    private static final double EPSILON = 1.0e-9d;

    @Test
    void noOccludersReturnsWholeImage() {
        List<PreviewOcclusionMath.Quad> quads = PreviewOcclusionMath.compute(
                10.0d, 20.0d, 200.0d, 100.0d,
                10.0d, 20.0d, 200.0d, 100.0d,
                false, List.of());

        assertEquals(1, quads.size());
        assertQuad(quads.get(0), 10.0d, 20.0d, 200.0d, 100.0d);
        assertEquals(0.0d, quads.get(0).u0(), EPSILON);
        assertEquals(0.0d, quads.get(0).v0(), EPSILON);
        assertEquals(1.0d, quads.get(0).u1(), EPSILON);
        assertEquals(1.0d, quads.get(0).v1(), EPSILON);
    }

    @Test
    void singleCornerOccluderLeavesTwoPieces() {
        List<PreviewOcclusionMath.Quad> quads = PreviewOcclusionMath.compute(
                0.0d, 0.0d, 100.0d, 100.0d,
                0.0d, 0.0d, 100.0d, 100.0d,
                false, List.of(occluder(0.0d, 0.0d, 0.25d, 0.25d)));

        assertEquals(2, quads.size());
        assertTrue(hasQuad(quads, 0.0d, 25.0d, 100.0d, 75.0d), "底部长条");
        assertTrue(hasQuad(quads, 25.0d, 0.0d, 75.0d, 25.0d), "右上短条");
        assertDisjointAndInside(quads, 0.0d, 0.0d, 100.0d, 100.0d);
        assertEquals(9375.0d, area(quads), EPSILON);
    }

    @Test
    void centeredHoleLeavesFourPieces() {
        List<PreviewOcclusionMath.Quad> quads = PreviewOcclusionMath.compute(
                0.0d, 0.0d, 100.0d, 100.0d,
                0.0d, 0.0d, 100.0d, 100.0d,
                false, List.of(occluder(0.25d, 0.25d, 0.5d, 0.5d)));

        assertEquals(4, quads.size());
        assertTrue(hasQuad(quads, 0.0d, 0.0d, 100.0d, 25.0d), "上方");
        assertTrue(hasQuad(quads, 0.0d, 75.0d, 100.0d, 25.0d), "下方");
        assertTrue(hasQuad(quads, 0.0d, 25.0d, 25.0d, 50.0d), "左侧");
        assertTrue(hasQuad(quads, 75.0d, 25.0d, 25.0d, 50.0d), "右侧");
        assertDisjointAndInside(quads, 0.0d, 0.0d, 100.0d, 100.0d);
        assertEquals(7500.0d, area(quads), EPSILON);
    }

    @Test
    void fullOcclusionReturnsEmpty() {
        List<PreviewOcclusionMath.Quad> quads = PreviewOcclusionMath.compute(
                0.0d, 0.0d, 100.0d, 100.0d,
                0.0d, 0.0d, 100.0d, 100.0d,
                false, List.of(occluder(0.0d, 0.0d, 1.0d, 1.0d)));

        assertTrue(quads.isEmpty());
    }

    @Test
    void overlappingOccludersAreSubtractedWithoutDoubleCounting() {
        List<double[]> occluders = List.of(
                occluder(0.0d, 0.0d, 0.5d, 0.5d),
                occluder(0.25d, 0.25d, 0.5d, 0.5d));

        List<PreviewOcclusionMath.Quad> quads = PreviewOcclusionMath.compute(
                0.0d, 0.0d, 100.0d, 100.0d,
                0.0d, 0.0d, 100.0d, 100.0d,
                false, occluders);

        assertEquals(5, quads.size());
        assertEquals(5625.0d, area(quads), EPSILON);
        assertDisjointAndInside(quads, 0.0d, 0.0d, 100.0d, 100.0d);
        assertNoOccludedPixels(quads, occluders, 0.0d, 0.0d, 100.0d, 100.0d);
    }

    @Test
    void uvCoordinatesFollowPiecePositionAndFlipY() {
        List<double[]> occluders = List.of(occluder(0.0d, 0.0d, 0.25d, 0.25d));
        List<PreviewOcclusionMath.Quad> normal = PreviewOcclusionMath.compute(
                20.0d, 40.0d, 200.0d, 100.0d,
                20.0d, 40.0d, 200.0d, 100.0d,
                false, occluders);

        assertEquals(2, normal.size());
        PreviewOcclusionMath.Quad bottom = findQuad(normal, 20.0d, 65.0d, 200.0d, 75.0d);
        assertNotNull(bottom);
        assertEquals(0.0d, bottom.u0(), EPSILON);
        assertEquals(1.0d, bottom.u1(), EPSILON);
        assertEquals(0.25d, bottom.v0(), EPSILON);
        assertEquals(1.0d, bottom.v1(), EPSILON);

        PreviewOcclusionMath.Quad right = findQuad(normal, 70.0d, 40.0d, 150.0d, 25.0d);
        assertNotNull(right);
        assertEquals(0.25d, right.u0(), EPSILON);
        assertEquals(1.0d, right.u1(), EPSILON);
        assertEquals(0.0d, right.v0(), EPSILON);
        assertEquals(0.25d, right.v1(), EPSILON);

        List<PreviewOcclusionMath.Quad> flipped = PreviewOcclusionMath.compute(
                20.0d, 40.0d, 200.0d, 100.0d,
                20.0d, 40.0d, 200.0d, 100.0d,
                true, occluders);

        assertEquals(2, flipped.size());
        PreviewOcclusionMath.Quad flippedBottom =
                findQuad(flipped, 20.0d, 65.0d, 200.0d, 75.0d);
        assertNotNull(flippedBottom);
        assertEquals(0.75d, flippedBottom.v0(), EPSILON);
        assertEquals(0.0d, flippedBottom.v1(), EPSILON);

        PreviewOcclusionMath.Quad flippedRight =
                findQuad(flipped, 70.0d, 40.0d, 150.0d, 25.0d);
        assertNotNull(flippedRight);
        assertEquals(1.0d, flippedRight.v0(), EPSILON);
        assertEquals(0.75d, flippedRight.v1(), EPSILON);
    }

    @Test
    void occludersUseBodyBoxThenIntersectContainImage() {
        // body 200x100，contain 后的图像在 x=50..150 的信箱布局中。
        List<PreviewOcclusionMath.Quad> letterbox = PreviewOcclusionMath.compute(
                50.0d, 0.0d, 100.0d, 100.0d,
                0.0d, 0.0d, 200.0d, 100.0d,
                false, List.of(occluder(0.0d, 0.0d, 0.25d, 1.0d)));
        assertEquals(1, letterbox.size());
        assertQuad(letterbox.get(0), 50.0d, 0.0d, 100.0d, 100.0d);

        List<PreviewOcclusionMath.Quad> clipped = PreviewOcclusionMath.compute(
                50.0d, 0.0d, 100.0d, 100.0d,
                0.0d, 0.0d, 200.0d, 100.0d,
                false, List.of(occluder(0.25d, 0.0d, 0.25d, 1.0d)));
        assertEquals(1, clipped.size());
        PreviewOcclusionMath.Quad remainder = clipped.get(0);
        assertQuad(remainder, 100.0d, 0.0d, 50.0d, 100.0d);
        assertEquals(0.5d, remainder.u0(), EPSILON);
        assertEquals(1.0d, remainder.u1(), EPSILON);
        assertEquals(0.0d, remainder.v0(), EPSILON);
        assertEquals(1.0d, remainder.v1(), EPSILON);
    }

    @Test
    void pieceCountIsCappedWithoutLeakingOccludedPixels() {
        List<double[]> stripes = new ArrayList<>();
        for (int index = 0; index < 100; index++) {
            stripes.add(occluder(index / 100.0d, 0.0d, 0.005d, 1.0d));
        }

        List<PreviewOcclusionMath.Quad> quads = PreviewOcclusionMath.compute(
                0.0d, 0.0d, 100.0d, 100.0d,
                0.0d, 0.0d, 100.0d, 100.0d,
                false, stripes);

        assertEquals(PreviewOcclusionMath.MAX_PIECES, quads.size());
        assertDisjointAndInside(quads, 0.0d, 0.0d, 100.0d, 100.0d);
        assertNoOccludedPixels(quads, stripes, 0.0d, 0.0d, 100.0d, 100.0d);
    }

    private static double[] occluder(double x, double y, double width, double height) {
        return new double[]{x, y, width, height};
    }

    private static boolean hasQuad(List<PreviewOcclusionMath.Quad> quads,
                                   double x, double y, double width, double height) {
        return findQuad(quads, x, y, width, height) != null;
    }

    private static PreviewOcclusionMath.Quad findQuad(List<PreviewOcclusionMath.Quad> quads,
                                                      double x, double y,
                                                      double width, double height) {
        for (PreviewOcclusionMath.Quad quad : quads) {
            if (close(quad.x(), x) && close(quad.y(), y)
                    && close(quad.width(), width) && close(quad.height(), height)) {
                return quad;
            }
        }
        return null;
    }

    private static void assertQuad(PreviewOcclusionMath.Quad quad,
                                   double x, double y, double width, double height) {
        assertEquals(x, quad.x(), EPSILON);
        assertEquals(y, quad.y(), EPSILON);
        assertEquals(width, quad.width(), EPSILON);
        assertEquals(height, quad.height(), EPSILON);
    }

    private static void assertDisjointAndInside(List<PreviewOcclusionMath.Quad> quads,
                                                double imageX, double imageY,
                                                double imageWidth, double imageHeight) {
        double maxX = imageX + imageWidth;
        double maxY = imageY + imageHeight;
        for (PreviewOcclusionMath.Quad quad : quads) {
            assertTrue(quad.width() > 0.0d && quad.height() > 0.0d);
            assertTrue(quad.x() >= imageX - EPSILON);
            assertTrue(quad.y() >= imageY - EPSILON);
            assertTrue(quad.x() + quad.width() <= maxX + EPSILON);
            assertTrue(quad.y() + quad.height() <= maxY + EPSILON);
        }
        for (int first = 0; first < quads.size(); first++) {
            for (int second = first + 1; second < quads.size(); second++) {
                assertFalse(overlaps(quads.get(first), quads.get(second)),
                        "可见块不应重叠: " + first + " / " + second);
            }
        }
    }

    private static void assertNoOccludedPixels(List<PreviewOcclusionMath.Quad> quads,
                                               List<double[]> occluders,
                                               double bodyX, double bodyY,
                                               double bodyWidth, double bodyHeight) {
        for (PreviewOcclusionMath.Quad quad : quads) {
            for (double[] normalized : occluders) {
                double x0 = bodyX + normalized[0] * bodyWidth;
                double y0 = bodyY + normalized[1] * bodyHeight;
                double x1 = x0 + normalized[2] * bodyWidth;
                double y1 = y0 + normalized[3] * bodyHeight;
                assertFalse(overlapArea(quad, x0, y0, x1, y1) > EPSILON,
                        "可见块不应覆盖遮挡区域");
            }
        }
    }

    private static double area(List<PreviewOcclusionMath.Quad> quads) {
        double total = 0.0d;
        for (PreviewOcclusionMath.Quad quad : quads) {
            total += quad.width() * quad.height();
        }
        return total;
    }

    private static boolean overlaps(PreviewOcclusionMath.Quad first,
                                    PreviewOcclusionMath.Quad second) {
        double x0 = Math.max(first.x(), second.x());
        double y0 = Math.max(first.y(), second.y());
        double x1 = Math.min(first.x() + first.width(), second.x() + second.width());
        double y1 = Math.min(first.y() + first.height(), second.y() + second.height());
        return x1 - x0 > EPSILON && y1 - y0 > EPSILON;
    }

    private static double overlapArea(PreviewOcclusionMath.Quad quad,
                                      double x0, double y0, double x1, double y1) {
        double overlapX = Math.min(quad.x() + quad.width(), x1) - Math.max(quad.x(), x0);
        double overlapY = Math.min(quad.y() + quad.height(), y1) - Math.max(quad.y(), y0);
        if (overlapX <= 0.0d || overlapY <= 0.0d) {
            return 0.0d;
        }
        return overlapX * overlapY;
    }

    private static boolean close(double first, double second) {
        return Math.abs(first - second) <= 1.0e-7d;
    }
}
