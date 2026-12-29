package dev.luban.app;

import static org.junit.Assert.*;

import org.junit.Test;

public class ReplyTextTest {
    @Test public void formatsHeadingsBulletsAndInlineCodeWithUtf16Offsets() {
        ReplyText reply = new ReplyText("## 结果\r\n- 📁 **目录**：`src/`\n\n完成");
        assertEquals("结果\n• 📁 目录：src/\n\n完成", reply.text.toString());
        assertEquals(3, reply.styles.size());
        check(reply, 0, ReplyText.Style.HEADING, "结果");
        check(reply, 1, ReplyText.Style.STRONG, "目录");
        check(reply, 2, ReplyText.Style.CODE, "src/");
    }

    @Test public void preservesWhitespaceAndLiteralMarkdownInStreamingCode() {
        String code = "# heading\n  **literal**\n- item";
        String start = "示例\n```sh\n" + code;
        for (String source : new String[]{start, start + "\n```"}) {
            ReplyText reply = new ReplyText(source);
            assertEquals("示例\n" + code, reply.text.toString());
            assertEquals(1, reply.styles.size());
            check(reply, 0, ReplyText.Style.CODE, code);
        }
    }

    @Test public void incompleteTokensAndMarkupStayLiteral() {
        String source = "**未完成\n`partial\n<a href='file:///'>link</a>\n#not a heading";
        ReplyText reply = new ReplyText(source);
        assertEquals(source, reply.text.toString());
        assertTrue(reply.styles.isEmpty());
    }

    private static void check(ReplyText reply, int index, ReplyText.Style style, String text) {
        ReplyText.Range range = reply.styles.get(index);
        assertEquals(style, range.style);
        assertEquals(text, reply.text.substring(range.start, range.end));
    }
}
