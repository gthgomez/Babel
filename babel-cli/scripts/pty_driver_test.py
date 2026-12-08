"""Terminal-style controls for the installed consumer's PTY driver."""
import unittest

from pty_driver import sgr_reset_at_exit


class TerminalStyleTest(unittest.TestCase):
    def test_a_reset_followed_by_color_leaves_terminal_dirty(self):
        self.assertFalse(sgr_reset_at_exit(b"\x1b[0m\x1b[31mexit"))
        self.assertFalse(sgr_reset_at_exit(b"\x1b[0m\x1b[38;2;0;0;0mexit"))

    def test_selective_resets_restore_the_terminal(self):
        self.assertTrue(sgr_reset_at_exit(b"\x1b[1;48:5:42mexit\x1b[22;49m"))
        self.assertTrue(sgr_reset_at_exit(b"\x1b[31mexit\x1b[39m"))
        self.assertTrue(sgr_reset_at_exit(b"\x1b[4:3mexit\x1b[4:0m"))

    def test_unreset_attributes_survive_plain_output(self):
        self.assertFalse(sgr_reset_at_exit(b"\x1b[0;1;34m\x1b[39m" + b" " * 500))
        self.assertTrue(sgr_reset_at_exit(b"\x1b[0;1;34m\x1b[39m" + b" " * 500 + b"\x1b[m"))


if __name__ == "__main__":
    unittest.main()
