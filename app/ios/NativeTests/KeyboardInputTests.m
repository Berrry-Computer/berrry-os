#import <XCTest/XCTest.h>
#import "../KeyboardInput.h"
@interface KeyboardInputTests : XCTestCase
@end
@implementation KeyboardInputTests
- (void)testCommittedTextAndDeletionReachWidgetOnce {
    BerrryKeyboardInput *input = [BerrryKeyboardInput new];
    NSMutableArray *events = [NSMutableArray new];
    input.keyHandler = ^(NSString *key, NSString *text) { [events addObject:@[key,text]]; };
    [input insertText:@"ab\né👩🏽‍💻"];
    [input deleteBackward];
    NSArray *expected = @[@[@"a",@"a"],@[@"b",@"b"],@[@"Enter",@""],@[@"é",@"é"],@[@"👩🏽‍💻",@"👩🏽‍💻"],@[@"Backspace",@""]];
    XCTAssertEqualObjects(events,expected);
    XCTAssertTrue(input.hasText);
    XCTAssertEqual(input.autocorrectionType,UITextAutocorrectionTypeNo);
}
- (void)testControlAccessoryIsOneShotAndClearsOnDismiss {
    BerrryKeyboardInput *input = [BerrryKeyboardInput new];
    NSMutableArray *events = [NSMutableArray new];
    input.keyHandler = ^(NSString *key, NSString *text) { [events addObject:@[key,text]]; };
    UIStackView *bar = (UIStackView *)input.inputAccessoryView.subviews.lastObject;
    UIButton *control = nil;
    for (UIView *view in bar.arrangedSubviews)
        if ([view.accessibilityIdentifier isEqual:@"native_key_Control"]) control = (UIButton *)view;
    XCTAssertNotNil(control);
    [control sendActionsForControlEvents:UIControlEventTouchUpInside];
    [input insertText:@"ca"];
    XCTAssertEqualObjects(events[0], (@[@"ctrl-c",@""]));
    XCTAssertEqualObjects(events[1], (@[@"a",@"a"]));
    [control sendActionsForControlEvents:UIControlEventTouchUpInside];
    [input resignFirstResponder];
    [input insertText:@"z"];
    XCTAssertEqualObjects(events.lastObject, (@[@"z",@"z"]));
}
- (void)testCompositionRevisionsCommitOnlyConfirmedText {
    BerrryKeyboardInput *input = [BerrryKeyboardInput new];
    NSMutableArray *events = [NSMutableArray new];
    input.keyHandler = ^(NSString *key, NSString *text) { [events addObject:@[key,text]]; };
    [input setMarkedText:@"ni" selectedRange:NSMakeRange(2,0)];
    XCTAssertNotNil(input.markedTextRange);
    [input setMarkedText:@"你好" selectedRange:NSMakeRange(2,0)];
    XCTAssertEqual(events.count,0);
    XCTAssertEqualObjects([input textInRange:input.markedTextRange],@"你好");
    [input unmarkText];
    XCTAssertEqualObjects(events, (@[@[@"你",@"你"],@[@"好",@"好"]]));
    XCTAssertNil(input.markedTextRange);
    XCTAssertEqualObjects(input.text,@"");
    [input unmarkText];
    XCTAssertEqual(events.count,2);
    [input setMarkedText:@"pending" selectedRange:NSMakeRange(7,0)];
    [input resignFirstResponder];
    XCTAssertEqual(events.count,2);
    XCTAssertEqualObjects(input.text,@"");
    [input insertText:@"x"];
    XCTAssertEqualObjects(events.lastObject, (@[@"x",@"x"]));
}
- (void)testCompositionReplacementAndDeletionStayNative {
    BerrryKeyboardInput *input = [BerrryKeyboardInput new];
    NSMutableArray *events = [NSMutableArray new];
    input.keyHandler = ^(NSString *key, NSString *text) { [events addObject:@[key,text]]; };
    [input setMarkedText:@"abc" selectedRange:NSMakeRange(3,0)];
    [input deleteBackward];
    XCTAssertEqual(events.count,0);
    // UIKit may delete the whole active marked candidate. It must never
    // delete a character from the widget while resolving that candidate.
    [input insertText:@"é👩🏽‍💻"];
    [input unmarkText];
    XCTAssertEqualObjects(events, (@[@[@"é",@"é"],@[@"👩🏽‍💻",@"👩🏽‍💻"]]));
    [input deleteBackward];
    XCTAssertEqualObjects(events.lastObject, (@[@"Backspace",@""]));
}
- (void)testCandidateInsertionAndEscapeClearPreview {
    BerrryKeyboardInput *input = [BerrryKeyboardInput new];
    NSMutableArray *events = [NSMutableArray new];
    input.keyHandler = ^(NSString *key, NSString *text) { [events addObject:@[key,text]]; };
    UILabel *preview = (UILabel *)input.inputAccessoryView.subviews.firstObject;
    [input setAttributedMarkedText:[[NSAttributedString alloc] initWithString:@"ni"] selectedRange:NSMakeRange(2,0)];
    XCTAssertEqualObjects(preview.text,@"ni");
    [input insertText:@"你"];
    [input unmarkText];
    XCTAssertEqualObjects(events, (@[@[@"你",@"你"]]));
    XCTAssertEqualObjects(preview.text,@"");
    [input setMarkedText:@"provisional" selectedRange:NSMakeRange(11,0)];
    UIStackView *bar = (UIStackView *)input.inputAccessoryView.subviews.lastObject;
    [(UIButton *)bar.arrangedSubviews[0] sendActionsForControlEvents:UIControlEventTouchUpInside];
    XCTAssertEqual(events.count,1);
    XCTAssertNil(input.markedTextRange);
    XCTAssertEqualObjects(preview.text,@"");
    [input setMarkedText:@"old" selectedRange:NSMakeRange(3,0)];
    [input replaceRange:input.markedTextRange withText:@"新"];
    [input unmarkText];
    XCTAssertEqualObjects(events.lastObject, (@[@"新",@"新"]));
    XCTAssertEqual(events.count,2);
}
- (void)testPhysicalShortcutMappingPreservesControls {
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardUpArrow characters:@"" modifiers:UIKeyModifierShift], @"selectup");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardDownArrow characters:@"" modifiers:UIKeyModifierShift], @"selectdown");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardLeftArrow characters:@"" modifiers:UIKeyModifierShift], @"selectleft");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardRightArrow characters:@"" modifiers:UIKeyModifierShift], @"selectright");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardHome characters:@"" modifiers:UIKeyModifierShift], @"selecthome");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardEnd characters:@"" modifiers:UIKeyModifierShift], @"selectend");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardZ characters:@"z" modifiers:UIKeyModifierCommand], @"undo");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardZ characters:@"Z" modifiers:UIKeyModifierCommand | UIKeyModifierShift], @"redo");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardC characters:@"c" modifiers:UIKeyModifierCommand], @"copy");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardV characters:@"v" modifiers:UIKeyModifierCommand], @"paste");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardX characters:@"x" modifiers:UIKeyModifierCommand], @"cut");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardA characters:@"a" modifiers:UIKeyModifierCommand], @"selectall");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardC characters:@"C" modifiers:UIKeyModifierControl], @"ctrl-c");
    XCTAssertNil([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardC characters:@"c" modifiers:0]);
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardTab characters:@"\t" modifiers:0], @"Tab");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardDeleteForward characters:@"" modifiers:0], @"delete");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeypadEnter characters:@"\n" modifiers:0], @"Enter");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardHome characters:@"" modifiers:0], @"home");
    XCTAssertEqualObjects([BerrryKeyboardInput specialKeyForCode:UIKeyboardHIDUsageKeyboardPageDown characters:@"" modifiers:0], @"pagedown");
}
@end
