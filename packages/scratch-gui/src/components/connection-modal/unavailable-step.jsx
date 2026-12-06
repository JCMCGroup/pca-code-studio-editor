import {FormattedMessage} from 'react-intl';
import PropTypes from 'prop-types';
import classNames from 'classnames';
import React from 'react';

import Box from '../box/box.jsx';
import Dots from './dots.jsx';
import helpIcon from './icons/help.svg';
import backIcon from './icons/back.svg';
import bluetoothIcon from './icons/bluetooth.svg';
import scratchLinkIcon from './icons/scratchlink.svg';

import styles from './connection-modal.css';

// Help for extensions that connect from the browser itself (the Robot Arm): nothing to install.
const BrowserConnectionHelp = props => (
    <div className={styles.scratchLinkHelp}>
        <div className={styles.scratchLinkHelpStep}>
            <div className={styles.helpStepNumber}>
                {'1'}
            </div>
            <div className={styles.helpStepImage}>
                <img
                    className={styles.scratchLinkIcon}
                    src={props.connectionSmallIconURL}
                />
            </div>
            <div className={styles.helpStepText}>
                <FormattedMessage
                    defaultMessage="No install is needed. Use the Chrome browser on your Chromebook."
                    description="Help for devices that connect straight from the browser, with no Scratch Link"
                    id="gui.connection.unavailable.noInstallNeeded"
                />
            </div>
        </div>
        <div className={styles.scratchLinkHelpStep}>
            <div className={styles.helpStepNumber}>
                {'2'}
            </div>
            <div className={styles.helpStepImage}>
                <img
                    className={styles.scratchLinkIcon}
                    src={bluetoothIcon}
                />
            </div>
            <div className={styles.helpStepText}>
                <FormattedMessage
                    // eslint-disable-next-line @stylistic/max-len
                    defaultMessage="Plug the device into your Chromebook with its USB cable, or turn on Bluetooth on the Chromebook. Then choose Try again."
                    description="Help for devices that connect by USB cable or Bluetooth from the browser"
                    id="gui.connection.unavailable.plugInOrBluetooth"
                />
            </div>
        </div>
    </div>
);

BrowserConnectionHelp.propTypes = {
    connectionSmallIconURL: PropTypes.string
};

const UnavailableStep = props => (
    <Box className={styles.body}>
        <Box className={styles.activityArea}>
            {props.connectsInBrowser ? <BrowserConnectionHelp {...props} /> : <div className={styles.scratchLinkHelp}>
                <div className={styles.scratchLinkHelpStep}>
                    <div className={styles.helpStepNumber}>
                        {'1'}
                    </div>
                    <div className={styles.helpStepImage}>
                        <img
                            className={styles.scratchLinkIcon}
                            src={scratchLinkIcon}
                        />
                    </div>
                    <div className={styles.helpStepText}>
                        <FormattedMessage
                            defaultMessage="Make sure you have Scratch Link installed and running"
                            description="Message for getting Scratch Link installed"
                            id="gui.connection.unavailable.installscratchlink"
                        />
                    </div>
                </div>
                <div className={styles.scratchLinkHelpStep}>
                    <div className={styles.helpStepNumber}>
                        {'2'}
                    </div>
                    <div className={styles.helpStepImage}>
                        <img
                            className={styles.scratchLinkIcon}
                            src={bluetoothIcon}
                        />
                    </div>
                    <div className={styles.helpStepText}>
                        <FormattedMessage
                            defaultMessage="Check that Bluetooth is enabled"
                            description="Message for making sure Bluetooth is enabled"
                            id="gui.connection.unavailable.enablebluetooth"
                        />
                    </div>
                </div>
            </div>}
        </Box>
        <Box className={styles.bottomArea}>
            <Dots
                error
                className={styles.bottomAreaItem}
                total={3}
            />
            <Box className={classNames(styles.bottomAreaItem, styles.buttonRow)}>
                <button
                    className={styles.connectionButton}
                    onClick={props.onScanning}
                >
                    <img
                        className={classNames(styles.buttonIconLeft, styles.buttonIconBack)}
                        src={backIcon}
                    />
                    <FormattedMessage
                        defaultMessage="Try again"
                        description="Button to initiate trying the device connection again after an error"
                        id="gui.connection.unavailable.tryagainbutton"
                    />
                </button>
                <button
                    className={styles.connectionButton}
                    onClick={props.onHelp}
                >
                    <img
                        className={styles.buttonIconLeft}
                        src={helpIcon}
                    />
                    <FormattedMessage
                        defaultMessage="Help"
                        description="Button to view help content"
                        id="gui.connection.unavailable.helpbutton"
                    />
                </button>
            </Box>
        </Box>
    </Box>
);

UnavailableStep.propTypes = {
    connectsInBrowser: PropTypes.bool,
    onHelp: PropTypes.func,
    onScanning: PropTypes.func
};

export default UnavailableStep;
