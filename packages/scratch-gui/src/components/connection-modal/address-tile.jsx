import {defineMessages, FormattedMessage, injectIntl} from 'react-intl';
import PropTypes from 'prop-types';
import React from 'react';
import bindAll from 'lodash.bindall';
import Box from '../box/box.jsx';

import styles from './connection-modal.css';

const messages = defineMessages({
    placeholder: {
        defaultMessage: 'e.g. 192.168.4.1',
        description: 'Placeholder for the address field when connecting to a device over Wi-Fi',
        id: 'gui.connection.address.placeholder'
    },
    label: {
        defaultMessage: 'Wi-Fi address',
        description: 'Accessible label for the address field when connecting to a device over Wi-Fi',
        id: 'gui.connection.address.label'
    }
});

const loadAddress = storageKey => {
    try {
        return (typeof localStorage === 'undefined') ? '' : (localStorage.getItem(storageKey) || '');
    } catch (e) {
        return '';
    }
};

/**
 * A peripheral tile with its own address field, for devices reached at an address the user types
 * (the Robot Arm over Wi-Fi). Connect calls onConnectingAtAddress synchronously inside the click.
 */
class AddressTile extends React.Component {
    constructor (props) {
        super(props);
        bindAll(this, [
            'handleChange',
            'handleSubmit'
        ]);
        this.state = {
            address: loadAddress(props.storageKey)
        };
    }
    handleChange (event) {
        this.setState({address: event.target.value});
    }
    handleSubmit (event) {
        event.preventDefault();
        const address = this.state.address.trim();
        if (address) this.props.onConnectingAtAddress(address);
    }
    render () {
        const hasAddress = this.state.address.trim().length > 0;
        return (
            <form
                className={styles.addressTile}
                onSubmit={this.handleSubmit}
            >
                <Box className={styles.peripheralTile}>
                    <Box className={styles.peripheralTileName}>
                        <img
                            className={styles.peripheralTileImage}
                            src={this.props.connectionSmallIconURL}
                        />
                        <Box className={styles.peripheralTileNameWrapper}>
                            <Box className={styles.peripheralTileNameLabel}>
                                <FormattedMessage
                                    defaultMessage="Device name"
                                    description="Label for field showing the device name"
                                    id="gui.connection.address.peripheral-name-label"
                                />
                            </Box>
                            <Box className={styles.peripheralTileNameText}>
                                {this.props.name}
                            </Box>
                        </Box>
                    </Box>
                    <Box className={styles.peripheralTileWidgets}>
                        <input
                            aria-label={this.props.intl.formatMessage(messages.label)}
                            className={styles.addressInput}
                            inputMode="url"
                            placeholder={this.props.intl.formatMessage(messages.placeholder)}
                            spellCheck={false}
                            type="text"
                            value={this.state.address}
                            onChange={this.handleChange}
                        />
                        <button
                            disabled={!hasAddress}
                            type="submit"
                        >
                            <FormattedMessage
                                defaultMessage="Connect"
                                description="Button to start connecting to a specific device"
                                id="gui.connection.address.connect"
                            />
                        </button>
                    </Box>
                </Box>
                {this.props.helpMessage && (
                    <div className={styles.addressHelp}>
                        {this.props.helpMessage}
                    </div>
                )}
            </form>
        );
    }
}

AddressTile.propTypes = {
    connectionSmallIconURL: PropTypes.string,
    helpMessage: PropTypes.node,
    intl: PropTypes.shape({
        formatMessage: PropTypes.func.isRequired
    }).isRequired,
    name: PropTypes.string,
    onConnectingAtAddress: PropTypes.func.isRequired,
    storageKey: PropTypes.string.isRequired
};

export default injectIntl(AddressTile);
